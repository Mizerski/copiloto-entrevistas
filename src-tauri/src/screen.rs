//! Print da tela: copia o monitor onde está o mouse e devolve um PNG. Janelas marcadas
//! como fora da captura (a do próprio copiloto, com a proteção ligada) não aparecem.

use std::ffi::c_void;

use windows::Win32::Foundation::POINT;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, GetMonitorInfoW,
    MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MonitorFromPoint, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

/// Acima disso a imagem é reduzida: a IA não lê melhor e o envio fica mais lento.
const MAX_WIDTH: usize = 2560;
/// Os provedores aceitam cerca de 5 MB por imagem, já em base64 (um terço maior).
const MAX_BYTES: usize = 3_500_000;

pub struct Shot {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Captura o monitor onde está o cursor.
pub fn capture() -> Result<Shot, String> {
    let (x, y, width, height) = monitor_under_cursor()?;
    let bgra = grab(x, y, width, height)?;
    let (source_w, source_h) = (width as usize, height as usize);
    let (mut rgb, mut width, mut height) = shrink(&bgra, source_w, source_h, MAX_WIDTH);
    let mut png = encode_png(&rgb, width as u32, height as u32)?;
    // Tela muito cheia de detalhe passa do que o provedor aceita por imagem.
    if png.len() > MAX_BYTES {
        (rgb, width, height) = shrink(&bgra, source_w, source_h, MAX_WIDTH / 2);
        png = encode_png(&rgb, width as u32, height as u32)?;
    }
    Ok(Shot {
        png,
        width: width as u32,
        height: height as u32,
    })
}

fn monitor_under_cursor() -> Result<(i32, i32, i32, i32), String> {
    unsafe {
        let mut point = POINT::default();
        // Sem cursor (sessão remota travada, por exemplo) fica o monitor principal.
        let _ = GetCursorPos(&mut point);
        let monitor = MonitorFromPoint(point, MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(monitor, &mut info).as_bool() {
            return Err("não achei o monitor pra capturar".into());
        }
        let r = info.rcMonitor;
        Ok((r.left, r.top, r.right - r.left, r.bottom - r.top))
    }
}

/// Copia o retângulo da área de trabalho. Devolve BGRA, de cima pra baixo.
fn grab(x: i32, y: i32, width: i32, height: i32) -> Result<Vec<u8>, String> {
    if width <= 0 || height <= 0 {
        return Err("monitor com tamanho inválido".into());
    }
    unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("o Windows não liberou a tela pra captura".into());
        }
        let memory = CreateCompatibleDC(Some(screen));
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let previous = SelectObject(memory, bitmap.into());
        let copied = BitBlt(memory, 0, 0, width, height, Some(screen), x, y, SRCCOPY);

        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                // Negativo: linhas de cima pra baixo.
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; width as usize * height as usize * 4];
        // O bitmap não pode estar selecionado num DC na hora de ler.
        SelectObject(memory, previous);
        let lines = GetDIBits(
            memory,
            bitmap,
            0,
            height as u32,
            Some(pixels.as_mut_ptr() as *mut c_void),
            &mut info,
            DIB_RGB_COLORS,
        );

        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(memory);
        ReleaseDC(None, screen);

        if let Err(e) = copied {
            return Err(format!("não copiou a tela: {e}"));
        }
        if lines == 0 {
            return Err("não leu a imagem da tela".into());
        }
        Ok(pixels)
    }
}

/// BGRA → RGB, reduzindo por média quando o monitor é mais largo que `MAX_WIDTH`.
fn shrink(bgra: &[u8], width: usize, height: usize, max_width: usize) -> (Vec<u8>, usize, usize) {
    let out_w = width.min(max_width);
    let out_h = (height * out_w / width).max(1);
    // Cada pixel de saída é a média do bloco de origem que ele cobre.
    let edges = |out: usize, len: usize| -> Vec<usize> { (0..=out).map(|i| i * len / out).collect() };
    let (xs, ys) = (edges(out_w, width), edges(out_h, height));
    let mut rgb = Vec::with_capacity(out_w * out_h * 3);
    for oy in 0..out_h {
        let (y0, y1) = (ys[oy], ys[oy + 1].max(ys[oy] + 1));
        for ox in 0..out_w {
            let (x0, x1) = (xs[ox], xs[ox + 1].max(xs[ox] + 1));
            let (mut r, mut g, mut b) = (0u32, 0u32, 0u32);
            for y in y0..y1 {
                for x in x0..x1 {
                    let i = (y * width + x) * 4;
                    b += bgra[i] as u32;
                    g += bgra[i + 1] as u32;
                    r += bgra[i + 2] as u32;
                }
            }
            let area = ((y1 - y0) * (x1 - x0)) as u32;
            rgb.extend_from_slice(&[(r / area) as u8, (g / area) as u8, (b / area) as u8]);
        }
    }
    (rgb, out_w, out_h)
}

fn encode_png(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(rgb).map_err(|e| e.to_string())?;
    }
    Ok(out)
}
