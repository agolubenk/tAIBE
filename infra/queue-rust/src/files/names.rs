//! Имя вложения: только для показа и для Content-Disposition; путь на диске — по id, без имени.

use super::sniff::Sniffed;

const NAME_MAX: usize = 120;
const TEXT_EXTS: [&str; 8] = ["txt", "log", "csv", "md", "json", "yaml", "yml", "out"];

fn image_exts(mime: &str) -> &'static [&'static str] {
    match mime {
        "image/png" => &["png"],
        "image/jpeg" => &["jpg", "jpeg"],
        "image/gif" => &["gif"],
        "image/webp" => &["webp"],
        _ => &[],
    }
}

fn is_unsafe(c: char) -> bool {
    let u = c as u32;
    u <= 0x1f
        || (0x7f..=0x9f).contains(&u)
        || u == 0x061c
        || u == 0x200e
        || u == 0x200f
        || (0x202a..=0x202e).contains(&u)
        || (0x2066..=0x2069).contains(&u)
}

fn split_ext(name: &str) -> (&str, String) {
    match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], name[dot + 1..].to_lowercase()),
        _ => (name, String::new()),
    }
}

fn allowed_ext(sniffed: &Sniffed, own: &str) -> String {
    if sniffed.kind == "text" {
        if TEXT_EXTS.contains(&own) {
            own.to_string()
        } else {
            "txt".into()
        }
    } else if sniffed.kind == "image" {
        let allowed = image_exts(&sniffed.mime);
        if allowed.contains(&own) {
            own.to_string()
        } else if allowed.is_empty() {
            sniffed.ext.clone()
        } else {
            sniffed.ext.clone()
        }
    } else {
        sniffed.ext.clone()
    }
}

/// NFC (в пределах std — уже нормализованные имена), без управляющих и bidi, без путей и ведущих точек,
/// не длиннее 120, расширение — по содержимому.
pub fn display_name(raw: &str, sniffed: &Sniffed) -> String {
    let stripped: String = raw.chars().filter(|c| !is_unsafe(*c)).collect();
    let mut path_clean = String::new();
    let mut prev_slash = false;
    for c in stripped.chars() {
        if c == '\\' || c == '/' {
            if !prev_slash {
                path_clean.push('_');
            }
            prev_slash = true;
        } else {
            prev_slash = false;
            path_clean.push(c);
        }
    }
    let mut spaced: String = path_clean.chars().fold(String::new(), |mut acc, c| {
        if c.is_whitespace() {
            if !acc.ends_with(' ') {
                acc.push(' ');
            }
        } else {
            acc.push(c);
        }
        acc
    });
    spaced = spaced.trim().to_string();
    let name = spaced.trim_start_matches('.').to_string();
    let (base0, own) = split_ext(&name);
    let ext = allowed_ext(sniffed, &own);
    let max_base = NAME_MAX.saturating_sub(ext.chars().count() + 1);
    let truncated: String = base0.chars().take(max_base).collect();
    let base = if truncated.trim().is_empty() {
        "file".to_string()
    } else {
        truncated.trim().to_string()
    };
    let base = if base.is_empty() { "file".to_string() } else { base };
    format!("{base}.{ext}")
}

fn percent_encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        let keep = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub fn ext_of(name: &str) -> String {
    let (_, ext) = split_ext(name);
    if ext.is_empty() {
        "bin".into()
    } else {
        ext
    }
}

/// RFC 5987: в filename* — всё, кроме unreserved, в percent-encoding; запасной ASCII filename без имени.
pub fn content_disposition(name: &str, ext: &str) -> String {
    let encoded = percent_encode_component(name);
    let safe_ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    format!("attachment; filename=\"file.{safe_ext}\"; filename*=UTF-8''{encoded}")
}

/// Процентное декодирование заголовка X-File-Name (decodeURIComponent): ошибка — пустая строка.
pub fn decode_name(raw: Option<&str>) -> String {
    let Some(raw) = raw else { return String::new() };
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return String::new();
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
            match hex {
                Some(b) => {
                    out.push(b);
                    i += 3;
                }
                None => return String::new(),
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::sniff::Sniffed;

    fn sn(kind: &str, mime: &str, ext: &str) -> Sniffed {
        Sniffed { kind: kind.into(), mime: mime.into(), ext: ext.into() }
    }

    #[test]
    fn display_name_cleans_paths_bidi_and_extension() {
        let pdf = sn("pdf", "application/pdf", "pdf");
        assert_eq!(display_name("../..\\.secret\u{202e}fdp.exe", &pdf), "_.._.secretfdp.pdf");
        assert_eq!(display_name("отчёт.exe", &pdf), "отчёт.pdf");
        let text = sn("text", "text/plain; charset=utf-8", "txt");
        assert_eq!(display_name("backend.log", &text), "backend.log");
        assert_eq!(display_name("evil.svg", &text), "evil.txt");
        let png = sn("image", "image/png", "png");
        assert_eq!(display_name("<img src=x onerror=alert(1)>.png", &png), "<img src=x onerror=alert(1)>.png");
    }

    #[test]
    fn content_disposition_is_rfc5987_and_safe() {
        assert_eq!(
            content_disposition("x\"; x=;.pdf", "pdf"),
            "attachment; filename=\"file.pdf\"; filename*=UTF-8''x%22%3B%20x%3D%3B.pdf"
        );
        let h = content_disposition("a\r\nb'(1)*!.txt", "txt");
        assert!(!h.contains('\r') && !h.contains('\n'));
        let star = h.split("filename*=UTF-8''").nth(1).unwrap();
        assert!(star.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '%' | '.' | '_' | '~' | '-')));
    }

    #[test]
    fn decode_name_percent_and_invalid() {
        assert_eq!(decode_name(Some("%D1%81%D0%BA%D1%80%D0%B8%D0%BD.png")), "скрин.png");
        assert_eq!(decode_name(Some("bad%ZZ")), "");
        assert_eq!(decode_name(None), "");
    }
}
