//! Tira um print do monitor onde está o mouse e grava o PNG no caminho dado.
//! Uso: cargo run --example print -- saida.png

fn main() {
    let path = std::env::args().nth(1).unwrap_or_else(|| "print.png".into());
    let started = std::time::Instant::now();
    match copiloto_entrevistas_lib::screen::capture() {
        Ok(shot) => {
            let ms = started.elapsed().as_millis();
            std::fs::write(&path, &shot.png).expect("gravar o PNG");
            println!(
                "{}x{}, {} KB, {ms} ms -> {path}",
                shot.width,
                shot.height,
                shot.png.len() / 1024
            );
        }
        Err(e) => eprintln!("falhou: {e}"),
    }
}
