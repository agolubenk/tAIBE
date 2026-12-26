//! Тип вложения — по содержимому, не по имени и не по mimetype клиента. Белый список:
//! картинки, PDF, docx/xlsx без макросов, UTF-8 текст без разметки. Всё остальное — 415.
//! Это второй ряд защиты: первый — отдача только attachment + nosniff + CSP sandbox.

use std::{collections::HashSet, fs, path::Path};

pub const HEAD_BYTES: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sniffed {
    pub kind: String,
    pub mime: String,
    pub ext: String,
}

pub struct Unsupported(pub String);

const ZIP_MAX_ENTRIES: usize = 5000;
const ZIP_MAX_CD_BYTES: usize = 2 * 1024 * 1024;
const CONTENT_TYPES_MAX_BYTES: usize = 1024 * 1024;
const ZIP_MAX_GAP: usize = 24;

fn starts_with(buf: &[u8], sig: &[u8]) -> bool {
    buf.len() >= sig.len() && &buf[..sig.len()] == sig
}

pub enum Head {
    Sniffed(Sniffed),
    Zip,
}

/// По первым байтам: картинка, PDF или «ZIP — разбирать дальше»; None — ни то ни другое (возможно, текст).
pub fn sniff_head(head: &[u8]) -> Option<Head> {
    if starts_with(head, &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some(Head::Sniffed(Sniffed { kind: "image".into(), mime: "image/png".into(), ext: "png".into() }));
    }
    if starts_with(head, &[0xff, 0xd8, 0xff]) {
        return Some(Head::Sniffed(Sniffed { kind: "image".into(), mime: "image/jpeg".into(), ext: "jpg".into() }));
    }
    if head.len() >= 6 && (&head[..6] == b"GIF87a" || &head[..6] == b"GIF89a") {
        return Some(Head::Sniffed(Sniffed { kind: "image".into(), mime: "image/gif".into(), ext: "gif".into() }));
    }
    if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return Some(Head::Sniffed(Sniffed { kind: "image".into(), mime: "image/webp".into(), ext: "webp".into() }));
    }
    if head.len() >= 5 && &head[..5] == b"%PDF-" {
        return Some(Head::Sniffed(Sniffed { kind: "pdf".into(), mime: "application/pdf".into(), ext: "pdf".into() }));
    }
    if starts_with(head, &[0x50, 0x4b, 0x03, 0x04]) {
        return Some(Head::Zip);
    }
    None
}

fn le16(b: &[u8], at: usize) -> Option<u16> {
    b.get(at..at + 2).map(|s| u16::from_le_bytes([s[0], s[1]]))
}

fn le32(b: &[u8], at: usize) -> Option<u32> {
    b.get(at..at + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

struct ZipEntry {
    name: String,
    flags: u16,
    method: u16,
    crc32: u32,
    compressed_size: u32,
    uncompressed_size: u32,
    local_offset: usize,
}

fn err<T>(msg: &str) -> Result<T, Unsupported> {
    Err(Unsupported(msg.to_string()))
}

/// docx/xlsx: центральный каталог И локальные заголовки. Расхождение имён, дубли, «дыры» между записями,
/// больше 5000 записей, ZIP64 — отказ. Макросы — отказ. Распаковывается только [Content_Types].xml до 1 МБ.
pub fn sniff_ooxml(path: &Path) -> Result<Sniffed, Unsupported> {
    let buf = fs::read(path).map_err(|e| Unsupported(format!("ZIP не читается: {e}")))?;
    let size = buf.len();
    if size < 22 {
        return err("Не ZIP: нет конца каталога");
    }
    let tail_len = size.min(22 + 0xffff);
    let tail_start = size - tail_len;
    let tail = &buf[tail_start..];
    let mut eocd_at: Option<usize> = None;
    if tail.len() >= 22 {
        for i in (0..=tail.len() - 22).rev() {
            if le32(tail, i) == Some(0x06054b50) {
                let comment = le16(tail, i + 20).map(|v| v as usize).unwrap_or(usize::MAX);
                if i + 22 + comment == tail.len() {
                    eocd_at = Some(i);
                    break;
                }
            }
        }
    }
    let Some(eocd) = eocd_at else { return err("Не ZIP: нет конца каталога") };
    let entries_total = le16(tail, eocd + 10).map(|v| v as usize).unwrap_or(0);
    let cd_size = le32(tail, eocd + 12).unwrap_or(0) as usize;
    let cd_offset = le32(tail, eocd + 16).unwrap_or(0) as usize;
    if entries_total == 0xffff || cd_size == 0xffffffff || cd_offset == 0xffffffff {
        return err("ZIP64 не принимается");
    }
    if entries_total == 0 || entries_total > ZIP_MAX_ENTRIES || cd_size > ZIP_MAX_CD_BYTES {
        return err("В архиве слишком много записей");
    }
    if cd_offset.checked_add(cd_size) != Some(tail_start + eocd) {
        return err("ZIP: каталог не на месте");
    }
    let Some(cd) = buf.get(cd_offset..cd_offset + cd_size) else {
        return err("ZIP: каталог не на месте");
    };
    let mut entries: Vec<ZipEntry> = Vec::with_capacity(entries_total);
    let mut names: HashSet<String> = HashSet::new();
    let mut p = 0usize;
    for _ in 0..entries_total {
        if p + 46 > cd.len() || le32(cd, p) != Some(0x02014b50) {
            return err("ZIP: битый каталог");
        }
        let name_len = le16(cd, p + 28).unwrap_or(0) as usize;
        let extra_len = le16(cd, p + 30).unwrap_or(0) as usize;
        let comment_len = le16(cd, p + 32).unwrap_or(0) as usize;
        let Some(name_bytes) = cd.get(p + 46..p + 46 + name_len) else {
            return err("ZIP: битый каталог");
        };
        let name = String::from_utf8_lossy(name_bytes).to_string();
        if !names.insert(name.clone()) {
            return err("ZIP: повтор имени записи");
        }
        entries.push(ZipEntry {
            name,
            flags: le16(cd, p + 8).unwrap_or(0),
            method: le16(cd, p + 10).unwrap_or(0),
            crc32: le32(cd, p + 16).unwrap_or(0),
            compressed_size: le32(cd, p + 20).unwrap_or(0),
            uncompressed_size: le32(cd, p + 24).unwrap_or(0),
            local_offset: le32(cd, p + 42).unwrap_or(0) as usize,
        });
        p += 46 + name_len + extra_len + comment_len;
    }
    entries.sort_by_key(|e| e.local_offset);
    let mut expected = 0usize;
    let mut content_types: Option<(ZipEntry, usize)> = None;
    for e in entries.iter() {
        if e.local_offset < expected || e.local_offset - expected > ZIP_MAX_GAP {
            return err("ZIP: записи не совпадают с каталогом");
        }
        let Some(lh) = buf.get(e.local_offset..e.local_offset.saturating_add(30)) else {
            return err("ZIP: нет локального заголовка");
        };
        if le32(lh, 0) != Some(0x04034b50) {
            return err("ZIP: нет локального заголовка");
        }
        let name_len = le16(lh, 26).unwrap_or(0) as usize;
        let extra_len = le16(lh, 28).unwrap_or(0) as usize;
        let Some(local_name_bytes) = buf.get(e.local_offset + 30..e.local_offset + 30 + name_len) else {
            return err("ZIP: нет локального заголовка");
        };
        if String::from_utf8_lossy(local_name_bytes) != e.name {
            return err("ZIP: имя в заголовке не совпадает с каталогом");
        }
        if !same_as_directory(lh, e) {
            return err("ZIP: заголовок записи не совпадает с каталогом");
        }
        let data_at = e.local_offset + 30 + name_len + extra_len;
        if e.name == "[Content_Types].xml" {
            content_types = Some((ZipEntry {
                name: e.name.clone(),
                flags: e.flags,
                method: e.method,
                crc32: e.crc32,
                compressed_size: e.compressed_size,
                uncompressed_size: e.uncompressed_size,
                local_offset: e.local_offset,
            }, data_at));
        }
        expected = data_at + e.compressed_size as usize;
    }
    if cd_offset < expected || cd_offset - expected > ZIP_MAX_GAP {
        return err("ZIP: записи не совпадают с каталогом");
    }
    if names.iter().any(|n| {
        let low = n.to_lowercase();
        low == "vbaproject.bin" || low.ends_with("/vbaproject.bin")
    }) {
        return err("Документ с макросами не принимается");
    }
    let kind = if names.contains("word/document.xml") {
        Some("doc")
    } else if names.contains("xl/workbook.xml") {
        Some("sheet")
    } else {
        None
    };
    let (Some(kind), Some((ct_entry, data_at))) = (kind, content_types) else {
        return err("Архив — не документ Word и не таблица Excel");
    };
    let xml = read_content_types(&buf, &ct_entry, data_at)?;
    if xml.to_lowercase().contains("macroenabled") {
        return err("Документ с макросами не принимается");
    }
    Ok(if kind == "doc" {
        Sniffed {
            kind: "doc".into(),
            mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document".into(),
            ext: "docx".into(),
        }
    } else {
        Sniffed {
            kind: "sheet".into(),
            mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".into(),
            ext: "xlsx".into(),
        }
    })
}

fn same_as_directory(lh: &[u8], e: &ZipEntry) -> bool {
    let flags = le16(lh, 6).unwrap_or(0);
    if le16(lh, 8).unwrap_or(0) != e.method || (flags & 0x08) != (e.flags & 0x08) {
        return false;
    }
    if flags & 0x08 != 0 {
        return true;
    }
    le32(lh, 14) == Some(e.crc32)
        && le32(lh, 18) == Some(e.compressed_size)
        && le32(lh, 22) == Some(e.uncompressed_size)
}

fn read_content_types(buf: &[u8], e: &ZipEntry, data_at: usize) -> Result<String, Unsupported> {
    if e.compressed_size as usize > CONTENT_TYPES_MAX_BYTES * 2 {
        return err("ZIP: [Content_Types].xml слишком большой");
    }
    let Some(raw) = buf.get(data_at..data_at + e.compressed_size as usize) else {
        return err("ZIP: [Content_Types].xml за границей файла");
    };
    if e.method == 0 {
        if raw.len() > CONTENT_TYPES_MAX_BYTES {
            return err("ZIP: [Content_Types].xml слишком большой");
        }
        return Ok(String::from_utf8_lossy(raw).to_string());
    }
    if e.method != 8 {
        return err("ZIP: неизвестное сжатие");
    }
    let out = inflate_raw(raw, CONTENT_TYPES_MAX_BYTES).map_err(|_| Unsupported("ZIP: [Content_Types].xml не распаковывается или больше 1 МБ".into()))?;
    Ok(String::from_utf8_lossy(&out).to_string())
}

struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
    bit: u32,
    acc: u32,
}

impl<'a> Bits<'a> {
    fn new(data: &'a [u8]) -> Self {
        Bits { data, pos: 0, bit: 0, acc: 0 }
    }
    fn bits(&mut self, n: u32) -> Result<u32, String> {
        let mut v = 0u32;
        for i in 0..n {
            if self.bit == 0 {
                if self.pos >= self.data.len() {
                    return Err("eof".into());
                }
                self.acc = self.data[self.pos] as u32;
                self.pos += 1;
                self.bit = 8;
            }
            v |= (self.acc & 1) << i;
            self.acc >>= 1;
            self.bit -= 1;
        }
        Ok(v)
    }
    fn align(&mut self) {
        self.bit = 0;
        self.acc = 0;
    }
}

struct Huffman {
    counts: [i32; 16],
    symbols: Vec<u16>,
}

impl Huffman {
    fn new(lengths: &[u8]) -> Result<Huffman, String> {
        let mut counts = [0i32; 16];
        for &l in lengths {
            if l > 15 {
                return Err("bad length".into());
            }
            counts[l as usize] += 1;
        }
        counts[0] = 0;
        let mut left: i32 = 1;
        for c in counts.iter().skip(1) {
            left <<= 1;
            left -= *c;
            if left < 0 {
                return Err("over-subscribed".into());
            }
        }
        let mut offs = [0i32; 16];
        for len in 1..15 {
            offs[len + 1] = offs[len] + counts[len];
        }
        let mut symbols = vec![0u16; lengths.len()];
        for (sym, &l) in lengths.iter().enumerate() {
            if l != 0 {
                let idx = offs[l as usize] as usize;
                if idx >= symbols.len() {
                    return Err("bad symbol".into());
                }
                symbols[idx] = sym as u16;
                offs[l as usize] += 1;
            }
        }
        Ok(Huffman { counts, symbols })
    }

    fn decode(&self, br: &mut Bits) -> Result<u16, String> {
        let mut code: i32 = 0;
        let mut first: i32 = 0;
        let mut index: i32 = 0;
        for len in 1..16 {
            code |= br.bits(1)? as i32;
            let count = self.counts[len];
            if code - count < first {
                let idx = (index + (code - first)) as usize;
                return self.symbols.get(idx).copied().ok_or_else(|| "bad code".to_string());
            }
            index += count;
            first += count;
            first <<= 1;
            code <<= 1;
        }
        Err("bad code".into())
    }
}

fn inflate_block(
    br: &mut Bits,
    lit: &Huffman,
    dist: &Huffman,
    out: &mut Vec<u8>,
    max_out: usize,
) -> Result<(), String> {
    const LEN_BASE: [usize; 29] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LEN_EXTRA: [u32; 29] = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DIST_BASE: [usize; 30] = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    const DIST_EXTRA: [u32; 30] = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    loop {
        let sym = lit.decode(br)? as usize;
        if sym < 256 {
            if out.len() >= max_out {
                return Err("output too big".into());
            }
            out.push(sym as u8);
        } else if sym == 256 {
            return Ok(());
        } else {
            let li = sym - 257;
            if li >= LEN_BASE.len() {
                return Err("bad length symbol".into());
            }
            let len = LEN_BASE[li] + br.bits(LEN_EXTRA[li])? as usize;
            let dsym = dist.decode(br)? as usize;
            if dsym >= DIST_BASE.len() {
                return Err("bad distance symbol".into());
            }
            let d = DIST_BASE[dsym] + br.bits(DIST_EXTRA[dsym])? as usize;
            if d == 0 || d > out.len() {
                return Err("distance too far".into());
            }
            if out.len() + len > max_out {
                return Err("output too big".into());
            }
            for _ in 0..len {
                let b = out[out.len() - d];
                out.push(b);
            }
        }
    }
}

/// raw DEFLATE (RFC 1951), как zlib.inflateRawSync с maxOutputLength.
pub fn inflate_raw(input: &[u8], max_out: usize) -> Result<Vec<u8>, String> {
    let mut br = Bits::new(input);
    let mut out: Vec<u8> = Vec::new();
    loop {
        let last = br.bits(1)?;
        let btype = br.bits(2)?;
        match btype {
            0 => {
                br.align();
                let len = br.bits(16)? as usize;
                let nlen = br.bits(16)? as usize;
                if (len ^ 0xffff) != nlen {
                    return Err("stored len mismatch".into());
                }
                if out.len() + len > max_out {
                    return Err("output too big".into());
                }
                // После align() аккумулятор пуст и pos указывает на следующий байт.
                let start = br.pos;
                let end = start.checked_add(len).ok_or("too big")?;
                if end > br.data.len() {
                    return Err("eof".into());
                }
                out.extend_from_slice(&br.data[start..end]);
                br.pos = end;
            }
            1 => {
                let mut lengths = [0u8; 288];
                for (i, l) in lengths.iter_mut().enumerate() {
                    *l = if i < 144 {
                        8
                    } else if i < 256 {
                        9
                    } else if i < 280 {
                        7
                    } else {
                        8
                    };
                }
                let lit = Huffman::new(&lengths)?;
                let dist = Huffman::new(&[5u8; 30])?;
                inflate_block(&mut br, &lit, &dist, &mut out, max_out)?;
            }
            2 => {
                let hlit = br.bits(5)? as usize + 257;
                let hdist = br.bits(5)? as usize + 1;
                let hclen = br.bits(4)? as usize + 4;
                const ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
                let mut cl = [0u8; 19];
                for i in 0..hclen {
                    cl[ORDER[i]] = br.bits(3)? as u8;
                }
                let cl_huff = Huffman::new(&cl)?;
                let total = hlit + hdist;
                if total > 320 {
                    return Err("too many lengths".into());
                }
                let mut lengths = vec![0u8; total];
                let mut i = 0usize;
                while i < total {
                    let sym = cl_huff.decode(&mut br)?;
                    match sym {
                        0..=15 => {
                            lengths[i] = sym as u8;
                            i += 1;
                        }
                        16 => {
                            if i == 0 {
                                return Err("repeat without previous".into());
                            }
                            let prev = lengths[i - 1];
                            let rep = br.bits(2)? as usize + 3;
                            if i + rep > total {
                                return Err("repeat overflow".into());
                            }
                            for k in 0..rep {
                                lengths[i + k] = prev;
                            }
                            i += rep;
                        }
                        17 => {
                            let rep = br.bits(3)? as usize + 3;
                            if i + rep > total {
                                return Err("repeat overflow".into());
                            }
                            i += rep;
                        }
                        18 => {
                            let rep = br.bits(7)? as usize + 11;
                            if i + rep > total {
                                return Err("repeat overflow".into());
                            }
                            i += rep;
                        }
                        _ => return Err("bad code length".into()),
                    }
                }
                let lit = Huffman::new(&lengths[..hlit])?;
                let dist = Huffman::new(&lengths[hlit..])?;
                inflate_block(&mut br, &lit, &dist, &mut out, max_out)?;
            }
            _ => return Err("bad block type".into()),
        }
        if last == 1 {
            break;
        }
    }
    Ok(out)
}

/// Текст: валидный UTF-8, без NUL; первый значимый символ — не «<» (любая разметка).
pub fn sniff_text(path: &Path) -> Result<Sniffed, Unsupported> {
    let bytes = fs::read(path).map_err(|e| Unsupported(format!("Файл не читается: {e}")))?;
    if bytes.contains(&0) {
        return err("Двоичный файл не принимается");
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| Unsupported("Файл не текст в UTF-8".into()))?;
    let significant = text.trim_start_matches(|c: char| c == '\u{feff}' || matches!(c, ' ' | '\t' | '\r' | '\n' | '\u{0c}'));
    if significant.starts_with('<') {
        return err("Разметка (HTML, SVG, XML) не принимается");
    }
    Ok(Sniffed { kind: "text".into(), mime: "text/plain; charset=utf-8".into(), ext: "txt".into() })
}

/// Полная проверка файла во временном каталоге.
pub fn sniff_file(path: &Path, head: &[u8]) -> Result<Sniffed, Unsupported> {
    match sniff_head(head) {
        Some(Head::Zip) => sniff_ooxml(path),
        Some(Head::Sniffed(s)) => Ok(s),
        None => sniff_text(path),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inflate_raw_reads_deflate_stream() {
        // python: zlib.compressobj(wbits=-15).compress(b'hello hello hello') + flush()
        let raw = [0xcb, 0x48, 0xcd, 0xc9, 0xc9, 0x57, 0xc8, 0x40, 0x90, 0x00];
        let out = inflate_raw(&raw, 1024).unwrap();
        assert_eq!(out, b"hello hello hello");
        assert!(inflate_raw(&raw, 3).is_err());
    }

    #[test]
    fn head_detects_images_pdf_zip() {
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2];
        match sniff_head(&png) {
            Some(Head::Sniffed(s)) => assert_eq!(s.mime, "image/png"),
            _ => panic!("png not sniffed"),
        }
        assert!(matches!(sniff_head(b"%PDF-1.7\n"), Some(Head::Sniffed(s)) if s.kind == "pdf"));
        assert!(matches!(sniff_head(&[0x50, 0x4b, 0x03, 0x04, 0]), Some(Head::Zip)));
        assert!(sniff_head(b"<svg>").is_none());
    }
}
