//! Разбор команды пункта очереди по словам shell — порт `server/queue/merge-cmd.ts`.
//!
//! Как её разобрал бы gh (pflag): номер PR, репозиторий, способ и заголовок коммита, и всё,
//! что консоль не повторит как терминал. Чистые функции без внешних зависимостей.

use regex::Regex;
use std::collections::HashMap;

const GH_PR_PATTERN: &str =
    r#"\bgh[ \t]+pr\b(?:\\[\s\S]|[<>]&|&>|[^\n;&|"'\\]|"(?:\\[\s\S]|[^"\\])*"|'[^']*')*"#;
const SHELL_WORD_PATTERN: &str = r#"(?:\\[\s\S]|[^\s"'\\]|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+"#;
const SEGMENT_PATTERN: &str =
    r#"(?:\\[\s\S]|[<>]&|&>|[^\n;&|"'\\]|"(?:\\[\s\S]|[^"\\])*"|'[^']*')+"#;
const PR_URL_PATTERN: &str =
    r"(?i)^https?://(?:www\.)?github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)(?:[/?#]\S*)?$";
const REPO_PATTERN: &str = r"^(?:[\w-]+\.[\w.-]+/)?[\w.-]+/[\w.-]+$";
const ASSIGN_PATTERN: &str = r"^[A-Za-z_]\w*=";
const GH_END_PATTERN: &str = r"(?:^|/)gh$";
const SHORT_BUNDLE_PATTERN: &str = r"^-[A-Za-z]*?R=?(.*)$";
const SAFE_WORD_PATTERN: &str = r"^[A-Za-z0-9_@%+=:,./~-]+$";
const FULL_SHA_PATTERN: &str = r"^[0-9a-f]{40}$";

fn re(p: &str) -> Regex {
    Regex::new(p).expect("regex")
}

const VALUE_LONG: &[&str] = &[
    "--repo",
    "--subject",
    "--body",
    "--body-file",
    "--match-head-commit",
    "--author-email",
];
const LEAD_WORDS: &[&str] = &[
    "(", "{", "!", "if", "then", "elif", "else", "do", "while", "until", "time", "command", "exec", "nohup",
    "builtin", "export", "env",
];

fn value_short(c: char) -> Option<&'static str> {
    match c {
        'R' => Some("--repo"),
        't' => Some("--subject"),
        'b' => Some("--body"),
        'F' => Some("--body-file"),
        'A' => Some("--author-email"),
        _ => None,
    }
}

fn short_bool(c: char) -> Option<&'static str> {
    match c {
        's' => Some("--squash"),
        'm' => Some("--merge"),
        'r' => Some("--rebase"),
        'd' => Some("--delete-branch"),
        _ => None,
    }
}

/// `[HOST/]OWNER/REPO`, как принимает `gh -R`, и URL репозитория → `owner/name`.
pub fn repo_name(v: &str) -> String {
    let s = re(r"(?i)^(?:https?://)?(?:www\.)?github\.com/").replace(v, "");
    let s = re(r"(?i)\.git$").replace(&s, "");
    re(r"/+$").replace(&s, "").to_string()
}

/// Перенаправление shell (`2>&1`, `>file`, `2>/dev/null`, `<in`, `&>log`) вместе с длиной оператора.
fn redirect_len(w: &str) -> Option<usize> {
    let bytes = w.as_bytes();
    let mut i = 0;
    if i < bytes.len() && bytes[i] == b'&' {
        i += 1;
    } else {
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
    }
    let rest = &w[i..];
    for op in [">>", ">&", "<&", ">|", "<>", "<<<", "<<", ">", "<"] {
        if let Some(after) = rest.strip_prefix(op) {
            if (op == ">" || op == "<") && after.starts_with('(') {
                continue;
            }
            return Some(i + op.len());
        }
    }
    None
}

/// Слова shell команды без перенаправлений; у голого оператора (`2>`, `>`) цель — следующее слово.
fn command_words(seg: &str) -> Vec<String> {
    let pattern = re(SHELL_WORD_PATTERN);
    let raw: Vec<&str> = pattern.find_iter(seg).map(|m| m.as_str()).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let w = raw[i];
        match redirect_len(w) {
            None => out.push(w.to_string()),
            Some(len) if len == w.len() => i += 1,
            Some(_) => {}
        }
        i += 1;
    }
    out
}

/// Слово shell → значение: кавычки сняты, `\x` → x (в двойных кавычках — только для $ ` " \ и перевода строки).
fn unquote(w: &str) -> String {
    let chars: Vec<char> = w.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            if i + 1 < chars.len() {
                out.push(chars[i + 1]);
                i += 2;
            } else {
                out.push('\\');
                i += 1;
            }
        } else if c == '"' {
            let mut j = i + 1;
            let mut inner = String::new();
            let mut closed = false;
            while j < chars.len() {
                if chars[j] == '\\' && j + 1 < chars.len() {
                    let next = chars[j + 1];
                    if matches!(next, '$' | '`' | '"' | '\\' | '\n') {
                        inner.push(next);
                    } else {
                        inner.push('\\');
                        inner.push(next);
                    }
                    j += 2;
                } else if chars[j] == '"' {
                    closed = true;
                    j += 1;
                    break;
                } else {
                    inner.push(chars[j]);
                    j += 1;
                }
            }
            if closed {
                out.push_str(&inner);
                i = j;
            } else {
                out.push(c);
                i += 1;
            }
        } else if c == '\'' {
            let mut j = i + 1;
            let mut inner = String::new();
            let mut closed = false;
            while j < chars.len() {
                if chars[j] == '\'' {
                    closed = true;
                    j += 1;
                    break;
                }
                inner.push(chars[j]);
                j += 1;
            }
            if closed {
                out.push_str(&inner);
                i = j;
            } else {
                out.push(c);
                i += 1;
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

/// Убирает строки в одинарных кавычках и экранирование `\x` — чтобы проверить, что shell подставит.
fn strip_quotes_escapes(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\'' {
            if let Some(end) = chars[i + 1..].iter().position(|&c| c == '\'') {
                i += end + 2;
                continue;
            }
        } else if chars[i] == '\\' && i + 1 < chars.len() {
            i += 2;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// $ и ` вне одинарных кавычек и без \ перед ними shell подставит; <( и >( — подстановка процесса.
fn expands(raw: &str) -> bool {
    re(r"[$`]|[<>]\(").is_match(&strip_quotes_escapes(raw))
}

#[derive(Default, Clone, Debug)]
pub struct Problems {
    pub repo: Option<String>,
    pub method: Option<String>,
    pub subject: Option<String>,
    pub other: Option<String>,
}

#[derive(Default, Clone, Debug)]
pub struct MergeFlags {
    pub pr: Option<i64>,
    /// Репозиторий из -R/--repo, из URL PR в аргументе или из GH_REPO= перед командой.
    pub repo: Option<String>,
    pub method: Option<String>,
    pub subject: Option<String>,
    /// Только сама команда мёржа (без того, что после && ; |) — по ней ищем метки пропуска CI.
    pub segment: String,
    pub problems: Problems,
}

fn flag_on(methods: &mut Vec<String>, flag: &str) {
    if matches!(flag, "--squash" | "--merge" | "--rebase") {
        methods.push(flag.trim_start_matches('-').to_string());
    }
}

fn take_flag(out: &mut MergeFlags, repos: &mut Vec<String>, raw: &[String], flag: &str, value: Option<String>, idx: usize) {
    let field = match flag {
        "--repo" => "repo",
        "--subject" => "subject",
        _ => return,
    };
    let bad_value = match &value {
        None => true,
        Some(v) if v.is_empty() || v.starts_with('-') => true,
        Some(_) => false,
    };
    if bad_value {
        let msg = format!("в команде у флага {flag} нет значения");
        match field {
            "repo" => out.problems.repo = Some(msg),
            _ => out.problems.subject = Some(msg),
        }
        return;
    }
    let v = value.unwrap_or_default();
    if expands(raw.get(idx).map(|s| s.as_str()).unwrap_or("")) {
        let msg = format!("в значении {flag} подстановка shell ($, ` или <(…)) — консоль её не выполнит");
        match field {
            "repo" => out.problems.repo = Some(msg),
            _ => out.problems.subject = Some(msg),
        }
    } else if field == "repo" {
        repos.push(repo_name(&v));
    } else {
        out.subject = Some(v);
    }
}

fn env_repos_scan(before: &str, pr: Option<i64>) -> FoundRepos {
    scan_repos(before, pr, true).0
}

/// Флаги `gh pr merge …` по словам shell, как их разбирает gh (pflag), а не по сырому тексту.
pub fn merge_flags(cmd: &str) -> MergeFlags {
    let gh_pr = re(GH_PR_PATTERN);
    let merges: Vec<(usize, usize, String)> = gh_pr
        .find_iter(cmd)
        .filter(|m| {
            let ws: Vec<String> = command_words(m.as_str()).into_iter().skip(2).map(|w| unquote(&w)).collect();
            let mut i = 0;
            while i < ws.len() {
                let w = &ws[i];
                if w == "-R" || w == "--repo" {
                    i += 2;
                    continue;
                }
                if !w.starts_with('-') {
                    return w == "merge";
                }
                i += 1;
            }
            false
        })
        .map(|m| (m.start(), m.end(), m.as_str().to_string()))
        .collect();

    let found = merges.first().cloned();
    let segment = found.as_ref().map(|m| m.2.clone()).unwrap_or_default();
    let before = match &found {
        Some((start, _, _)) => &cmd[..*start],
        None => "",
    };
    let raw = command_words(&segment);
    let words: Vec<String> = raw.iter().map(|w| unquote(w)).collect();
    let mut out = MergeFlags { segment: segment.clone(), ..Default::default() };
    if merges.len() > 1 {
        out.problems.other = Some(format!(
            "в команде {} мёржа — консоль вливает один PR за пункт",
            merges.len()
        ));
    }
    if let Some((_, end, _)) = &found {
        if matches!(cmd[*end..].chars().next(), Some('"') | Some('\'')) {
            out.problems.other.get_or_insert_with(|| "в команде кавычка без пары".into());
        }
    }
    if found.is_none() && re(r"\bgh\b").is_match(cmd) && re(r"\bmerge\b").is_match(cmd) {
        out.problems.repo = Some("команду мёржа консоль не разобрала — PR и репозиторий из неё не ясны".into());
    }

    let mut sub = false;
    let mut repos: Vec<String> = Vec::new();
    let mut methods: Vec<String> = Vec::new();
    let mut i = 2;
    while i < words.len() {
        let word = &words[i];
        if word.starts_with("--") {
            let eq = word.find('=').filter(|&p| p > 0);
            let flag = match eq {
                Some(p) => &word[..p],
                None => word.as_str(),
            };
            if VALUE_LONG.contains(&flag) {
                let (val, idx) = if let Some(p) = eq {
                    (Some(word[p + 1..].to_string()), i)
                } else {
                    i += 1;
                    (words.get(i).cloned(), i)
                };
                take_flag(&mut out, &mut repos, &raw, flag, val, idx);
            } else {
                flag_on(&mut methods, flag);
            }
        } else if word.len() > 1 && word.starts_with('-') {
            let chars: Vec<char> = word.chars().collect();
            let mut j = 1;
            while j < chars.len() {
                if let Some(long) = value_short(chars[j]) {
                    let rest: String = chars[j + 1..].iter().collect();
                    let rest = rest.strip_prefix('=').map(|s| s.to_string()).unwrap_or(rest);
                    let (val, idx) = if !rest.is_empty() {
                        (Some(rest), i)
                    } else {
                        i += 1;
                        (words.get(i).cloned(), i)
                    };
                    take_flag(&mut out, &mut repos, &raw, long, val, idx);
                    break;
                }
                if let Some(b) = short_bool(chars[j]) {
                    flag_on(&mut methods, b);
                }
                j += 1;
            }
        } else if !sub {
            sub = word == "merge";
        } else if out.pr.is_none() {
            if let Some(caps) = re(PR_URL_PATTERN).captures(word) {
                repos.push(repo_name(caps.get(1).map(|m| m.as_str()).unwrap_or("")));
                out.pr = caps
                    .get(2)
                    .and_then(|m| m.as_str().parse::<i64>().ok())
                    .filter(|&n| n != 0);
            } else if re(r"^#?\d+$").is_match(word) {
                out.pr = word
                    .trim_start_matches('#')
                    .parse::<i64>()
                    .ok()
                    .filter(|&n| n != 0);
            } else {
                out.problems.repo.get_or_insert_with(|| {
                    format!(
                        "аргумент «{}» консоль не разбирает — нужен номер PR",
                        word.chars().take(80).collect::<String>()
                    )
                });
            }
        } else {
            out.problems
                .repo
                .get_or_insert_with(|| "в команде мёржа больше одного аргумента".into());
        }
        i += 1;
    }

    let env = env_repos_scan(before, out.pr);
    if let Some(p) = env.problems.first() {
        out.problems.repo.get_or_insert_with(|| p.clone());
    }
    let mut env_repos = env.repos;
    if let Some(last) = env_repos.pop() {
        repos.push(last);
    }
    let mut distinct: Vec<String> = Vec::new();
    for r in &repos {
        let l = r.to_lowercase();
        if !distinct.contains(&l) {
            distinct.push(l);
        }
    }
    if distinct.len() > 1 {
        let mut exact: Vec<String> = Vec::new();
        for r in &repos {
            if !exact.contains(r) {
                exact.push(r.clone());
            }
        }
        out.problems.repo = Some(format!("команда называет разные репозитории: {}", exact.join(", ")));
    } else if let Some(first) = repos.first() {
        out.repo = Some(first.clone());
    } else if re(r#"(?:^|[\s;&|("'`])(?:cd|pushd)\s"#).is_match(before) {
        out.problems
            .repo
            .get_or_insert_with(|| "команда сначала переходит в другую папку (cd), репозиторий PR из неё не ясен".into());
    }
    if methods.iter().any(|m| m == "rebase") {
        out.problems.method = Some("rebase из очереди не поддерживается (только merge и squash)".into());
    } else if methods.len() > 1 {
        out.problems.method = Some("в команде несколько способов мёржа сразу".into());
    } else {
        out.method = if methods.iter().any(|m| m == "squash") {
            Some("squash".into())
        } else if methods.iter().any(|m| m == "merge") {
            Some("merge".into())
        } else {
            None
        };
    }
    out
}

#[derive(Default, Clone, Debug)]
pub struct FoundRepos {
    pub repos: Vec<String>,
    pub problems: Vec<String>,
}

/// Значение -R, --repo, GH_REPO= или URL PR: имя — в repos; подстановка shell — в problems.
fn add_repo(out: &mut FoundRepos, raw: &str, value: &str, what: &str) {
    if expands(raw) {
        out.problems.push(format!(
            "в значении {what} подстановка shell ($, ` или <(…)) — консоль её не выполнит"
        ));
        return;
    }
    let first = value.split(|c| matches!(c, ';' | '&' | '|' | ')')).next().unwrap_or("");
    let name = repo_name(first);
    if re(REPO_PATTERN).is_match(&name) {
        out.repos.push(name);
    }
}

/// -R/--repo и URL PR команды `gh pr <что-то> …`; same — команда о PR с номером pr.
fn gh_pr_flags(raw: &[String], words: &[String], from: usize, pr: Option<i64>) -> (FoundRepos, bool) {
    let mut out = FoundRepos::default();
    let mut same = false;
    let mut k = from;
    while k < words.len() {
        let w = &words[k];
        if w.chars().any(|c| c.is_whitespace()) {
            k += 1;
            continue;
        }
        let bundle: Option<String> = if w.starts_with("--") {
            None
        } else {
            re(SHORT_BUNDLE_PATTERN)
                .captures(w)
                .map(|c| c.get(1).map(|m| m.as_str().to_string()).unwrap_or_default())
        };
        if w == "--repo" || bundle.as_deref() == Some("") {
            let next_raw = raw.get(k + 1).map(|s| s.as_str()).unwrap_or("");
            let next_word = words.get(k + 1).map(|s| s.as_str()).unwrap_or("");
            add_repo(&mut out, next_raw, next_word, w);
            k += 2;
            continue;
        }
        if bundle.is_some() || w.starts_with("--repo=") {
            let value = bundle.unwrap_or_else(|| w.get(7..).unwrap_or("").to_string());
            add_repo(&mut out, raw.get(k).map(|s| s.as_str()).unwrap_or(""), &value, "-R");
            k += 1;
            continue;
        }
        if let Some(caps) = re(PR_URL_PATTERN).captures(w) {
            let num = caps.get(2).and_then(|m| m.as_str().parse::<i64>().ok()).unwrap_or(0);
            if pr == Some(num) {
                same = true;
                add_repo(
                    &mut out,
                    raw.get(k).map(|s| s.as_str()).unwrap_or(""),
                    caps.get(1).map(|m| m.as_str()).unwrap_or(""),
                    "URL PR",
                );
            }
        } else if re(r"^#?\d+$").is_match(w) {
            let num = w.trim_start_matches('#').parse::<i64>().unwrap_or(0);
            if pr == Some(num) {
                same = true;
            }
        }
        k += 1;
    }
    (out, same)
}

fn into(to: &mut FoundRepos, from: &FoundRepos) {
    to.repos.extend(from.repos.iter().cloned());
    to.problems.extend(from.problems.iter().cloned());
}

/// Репозитории, названные в строке о PR `pr`, по командам shell.
fn scan_repos(cmd: &str, pr: Option<i64>, before_merge: bool) -> (FoundRepos, FoundRepos) {
    let mut env = FoundRepos::default();
    let mut prs = FoundRepos::default();
    let seg_re = re(SEGMENT_PATTERN);
    let cont_re = re(r"\\\r?\n");
    for m in seg_re.find_iter(cmd) {
        let tail = before_merge && m.end() == cmd.len();
        let replaced = cont_re.replace_all(m.as_str(), " ");
        let mut raw = command_words(&replaced);
        if let Some(first) = raw.first() {
            let mut chars = first.chars();
            if matches!(chars.next(), Some('(') | Some('{')) && chars.as_str().chars().next().is_some() {
                raw[0] = chars.as_str().to_string();
            }
        }
        let words: Vec<String> = raw.iter().map(|w| unquote(w)).collect();
        let mut prefix = FoundRepos::default();
        let mut i = 0;
        let mut exported = false;
        while i < words.len() {
            let w = &words[i];
            let r = &raw[i];
            if LEAD_WORDS.contains(&w.as_str()) {
                if w == "export" {
                    exported = true;
                }
                i += 1;
                continue;
            }
            if !re(ASSIGN_PATTERN).is_match(r) {
                break;
            }
            if let Some(rest_raw) = r.strip_prefix("GH_REPO=") {
                let value = w.get(8..).unwrap_or("");
                if exported {
                    add_repo(&mut env, rest_raw, value, "GH_REPO=");
                } else {
                    add_repo(&mut prefix, rest_raw, value, "GH_REPO=");
                }
            }
            i += 1;
        }
        if i >= words.len() || tail {
            into(&mut env, &prefix);
            continue;
        }
        if !re(GH_END_PATTERN).is_match(&words[i]) || words.get(i + 1).map(|s| s.as_str()) != Some("pr") {
            continue;
        }
        let (flags, same) = gh_pr_flags(&raw, &words, i + 2, pr);
        if same {
            into(&mut prs, &prefix);
            into(&mut prs, &flags);
        }
    }
    (env, prs)
}

/// Репозитории, названные вне команды мёржа о том же PR: GH_REPO= и `gh pr … <pr>` с -R/--repo или URL PR.
pub fn loose_repos(cmd: &str, pr: Option<i64>) -> FoundRepos {
    let (env, prs) = scan_repos(cmd, pr, false);
    let mut out = FoundRepos::default();
    out.repos.extend(prs.repos);
    out.repos.extend(env.repos);
    out.problems.extend(prs.problems);
    out.problems.extend(env.problems);
    out
}

/// Папка чекаута репозитория на машине владельца/агента: `~/Desktop/Development/<name>`.
pub fn repo_dir_of(repo: &str, dirs: &HashMap<String, String>) -> String {
    if let Some((_, v)) = dirs.iter().find(|(k, _)| k.to_lowercase() == repo.to_lowercase()) {
        return v.clone();
    }
    format!("~/Desktop/Development/{}", repo.split('/').nth(1).unwrap_or(repo))
}

fn shell_word(s: &str) -> String {
    if re(SAFE_WORD_PATTERN).is_match(s) {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// Готовая команда для терминала/агента: перейти в папку нужного репозитория и влить PR.
pub fn gh_merge_command(
    pr: i64,
    repo: &str,
    sha: Option<&str>,
    method: Option<&str>,
    subject: Option<&str>,
    dir: Option<&str>,
) -> String {
    let dir = dir
        .map(|s| s.to_string())
        .unwrap_or_else(|| repo_dir_of(repo, &HashMap::new()));
    let mut parts = vec![
        "cd".to_string(),
        shell_word(&dir),
        "&&".to_string(),
        "gh".to_string(),
        "pr".to_string(),
        "merge".to_string(),
        pr.to_string(),
        "-R".to_string(),
        shell_word(repo),
    ];
    if let Some(sha) = sha {
        if re(FULL_SHA_PATTERN).is_match(sha) {
            parts.push("--match-head-commit".into());
            parts.push(sha.to_string());
        }
    }
    if method == Some("squash") {
        parts.push("--squash".into());
    }
    if let Some(subject) = subject {
        if !subject.is_empty() {
            parts.push("--subject".into());
            parts.push(shell_word(subject));
        }
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flags(cmd: &str) -> MergeFlags {
        merge_flags(cmd)
    }

    #[test]
    fn repo_dir_and_merge_command() {
        let empty = HashMap::new();
        assert_eq!(repo_dir_of("agolubenk/tAIBE", &empty), "~/Desktop/Development/tAIBE");
        assert_eq!(repo_dir_of("agolubenk/HR_Helper-v2", &empty), "~/Desktop/Development/HR_Helper-v2");
        let mut dirs = HashMap::new();
        dirs.insert("AGOLUBENK/taibe".to_string(), "/opt/tAIBE".to_string());
        assert_eq!(repo_dir_of("agolubenk/tAIBE", &dirs), "/opt/tAIBE");
        let sha = "a".repeat(40);
        assert_eq!(
            gh_merge_command(898, "agolubenk/tAIBE", Some(&sha), Some("squash"), Some("fix(oq): x 'y'"), None),
            format!(
                "cd ~/Desktop/Development/tAIBE && gh pr merge 898 -R agolubenk/tAIBE --match-head-commit {sha} --squash --subject 'fix(oq): x '\\''y'\\'''"
            )
        );
        assert_eq!(
            gh_merge_command(5, "agolubenk/tAIBE", None, None, None, None),
            "cd ~/Desktop/Development/tAIBE && gh pr merge 5 -R agolubenk/tAIBE"
        );
    }

    #[test]
    fn parses_flags_of_merge_command_only() {
        let f = flags("gh pr merge 5 --squash --subject \"fix: a; b | c\" && curl -s https://x");
        assert_eq!(f.pr, Some(5));
        assert_eq!(f.method.as_deref(), Some("squash"));
        assert_eq!(f.subject.as_deref(), Some("fix: a; b | c"));
        assert_eq!(f.repo, None);
        assert_eq!(f.segment.trim_end(), "gh pr merge 5 --squash --subject \"fix: a; b | c\"");

        let f = flags("gh pr merge 5 --merge && curl -s https://x -t 1");
        assert_eq!(f.method.as_deref(), Some("merge"));
        assert_eq!(f.subject, None);

        let f = flags("gh pr merge 5 -s -t 'docs: x [skip ci]' --repo=agolubenk/tAIBE");
        assert_eq!(f.method.as_deref(), Some("squash"));
        assert_eq!(f.subject.as_deref(), Some("docs: x [skip ci]"));
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));

        let f = flags("gh pr merge 5 --merge --subject \"fix -s flag\"");
        assert_eq!(f.method.as_deref(), Some("merge"));
        assert_eq!(f.subject.as_deref(), Some("fix -s flag"));

        let f = flags("gh pr merge 5 --body \"use -t x, see -R other/repo\" --subject \"real\"");
        assert_eq!(f.subject.as_deref(), Some("real"));
        assert_eq!(f.repo, None);

        let f = flags("gh pr merge 5 --repo");
        assert_eq!(f.repo, None);
        assert!(f.problems.repo.as_deref().unwrap().contains("нет значения"));

        let f = flags("gh pr merge #41 -ds");
        assert_eq!(f.pr, Some(41));
        assert_eq!(f.method.as_deref(), Some("squash"));

        let f = flags("gh pr merge https://github.com/agolubenk/tAIBE/pull/41/files --squash");
        assert_eq!(f.pr, Some(41));
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(f.method.as_deref(), Some("squash"));

        let f = flags("gh pr merge 41 -R=agolubenk/tAIBE");
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));

        let f = flags("gh pr merge 41 -R github.com/agolubenk/HR_Helper-v2");
        assert_eq!(f.repo.as_deref(), Some("agolubenk/HR_Helper-v2"));
        assert_eq!(f.problems.repo, None);

        let f = flags("gh pr merge 41 --rebase");
        assert!(f.problems.method.as_deref().unwrap().contains("rebase"));

        let f = flags("gh pr merge 41 --squash --merge");
        assert!(f.problems.method.as_deref().unwrap().contains("несколько способов"));

        let f = flags("gh pr merge 41 -t --squash");
        assert_eq!(f.subject, None);
        assert!(f.problems.subject.as_deref().unwrap().contains("нет значения"));
    }

    #[test]
    fn shell_expansions_and_quoted_values() {
        let f = flags("gh pr merge 41 --squash --subject \"$(git log -1 --format=%s)\"");
        assert_eq!(f.subject, None);
        assert!(f.problems.subject.as_deref().unwrap().contains("подстановка"));

        let f = flags("gh pr merge 41 --squash --subject `date`");
        assert!(f.problems.subject.as_deref().unwrap().contains("подстановка"));

        let f = flags("gh pr merge 41 --squash --subject 'cost $5 fix'");
        assert_eq!(f.subject.as_deref(), Some("cost $5 fix"));
        assert_eq!(f.problems.subject, None);

        let f = flags("gh pr merge 41 --squash --subject <(cat)");
        assert_eq!(f.subject, None);
        assert!(f.problems.subject.as_deref().unwrap().contains("подстановка shell"));

        let f = flags("gh pr merge 41 --squash -t '<(cat)'");
        assert_eq!(f.subject.as_deref(), Some("<(cat)"));
        assert_eq!(f.problems.subject, None);

        let f = flags("gh pr merge 41 --subject it\\'s -R agolubenk/tAIBE");
        assert_eq!(f.subject.as_deref(), Some("it's"));
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(f.problems.other, None);

        let f = flags("gh pr merge 41 --subject \"a \\\"b\\\" c\" --squash");
        assert_eq!(f.subject.as_deref(), Some("a \"b\" c"));
        assert_eq!(f.method.as_deref(), Some("squash"));

        let f = flags("gh pr merge 41 --subject it's -R agolubenk/tAIBE");
        assert!(f.problems.other.as_deref().unwrap().contains("без пары"));

        let f = flags("gh pr merge 41 --subject \"\\$HOME\"");
        assert_eq!(f.subject.as_deref(), Some("$HOME"));
        assert_eq!(f.problems.subject, None);
    }

    #[test]
    fn redirects_and_process_substitution() {
        let sha = "a".repeat(40);
        let f = flags(&format!(
            "gh pr merge 537 --squash --match-head-commit {sha} --subject \"fix(calendar): IS-221 (#537)\" 2>&1"
        ));
        assert_eq!(f.pr, Some(537));
        assert_eq!(f.method.as_deref(), Some("squash"));
        assert_eq!(f.subject.as_deref(), Some("fix(calendar): IS-221 (#537)"));
        assert_eq!(f.problems.other, None);
        assert_eq!(f.problems.repo, None);

        let f = flags("gh pr merge 5 --squash 2>/dev/null");
        assert_eq!(f.pr, Some(5));
        assert_eq!(f.problems.repo, None);

        let f = flags("gh pr merge 5 &>merge.log");
        assert_eq!(f.pr, Some(5));

        let f = flags("gh pr merge 5 2>&1 | tee merge.log");
        assert_eq!(f.pr, Some(5));

        let f = flags("gh pr merge 5 2>&1 --squash");
        assert_eq!(f.method.as_deref(), Some("squash"));

        let f = flags("gh pr merge 5 > merge.log --squash -t \"x\"");
        assert_eq!(f.method.as_deref(), Some("squash"));
        assert_eq!(f.subject.as_deref(), Some("x"));

        let f = flags("gh pr merge 534 2>&1 && sleep 5 && gh pr merge 535 2>&1");
        assert!(f.problems.other.as_deref().unwrap().contains("2 мёржа"));

        let f = flags("gh pr merge 5 \"2>&1\"");
        assert!(f.problems.repo.as_deref().unwrap().contains("больше одного аргумента"));

        let f = flags("gh pr merge 5 --squash --body-file <(cat) -t \"x\"");
        assert_eq!(f.pr, Some(5));
        assert_eq!(f.subject.as_deref(), Some("x"));
        assert_eq!(f.problems.repo, None);

        let f = flags("gh pr merge 5 --squash --body-file <(echo x)");
        assert!(f.problems.repo.as_deref().unwrap().contains("больше одного аргумента"));
    }

    #[test]
    fn repo_from_flags_url_env_and_loose_commands() {
        // GH_REPO= перед командой и слитный -R.
        let f = flags("GH_REPO=agolubenk/tAIBE gh pr merge 41");
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));
        assert_eq!(f.problems.repo, None);

        let f = flags("gh pr merge 5 -RRedHat/x");
        assert_eq!(f.repo.as_deref(), Some("RedHat/x"));
        assert_eq!(f.problems.repo, None);

        let f = flags("gh pr -R agolubenk/tAIBE merge 41");
        assert_eq!(f.pr, Some(41));
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));

        let f = flags("gh pr  merge 41 -R agolubenk/tAIBE");
        assert_eq!(f.repo.as_deref(), Some("agolubenk/tAIBE"));

        // cd в другую папку — репозиторий не ясен.
        let f = flags("cd ~/Desktop/Development/tAIBE && gh pr merge 41");
        assert_eq!(f.pr, Some(41));
        assert_eq!(f.repo, None);
        assert!(f.problems.repo.as_deref().unwrap().contains("(cd)"));

        let f = flags("bash -c \"cd ~/tAIBE && gh pr merge 41\"");
        assert!(f.problems.repo.as_deref().unwrap().contains("(cd)"));

        let f = flags("ssh vps 'cd /srv/tAIBE && gh pr merge 41'");
        assert!(f.problems.repo.as_deref().unwrap().contains("(cd)"));
    }

    #[test]
    fn loose_repos_finds_other_commands_for_same_pr() {
        let l = loose_repos("gh pr checks 41 -R agolubenk/tAIBE && gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["agolubenk/tAIBE"]);
        assert!(l.problems.is_empty());

        let l = loose_repos("gh pr view 41 --repo=agolubenk/tAIBE; gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["agolubenk/tAIBE"]);

        let l = loose_repos("export GH_REPO=\"agolubenk/tAIBE\"; gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["agolubenk/tAIBE"]);

        let l = loose_repos("gh pr view https://github.com/agolubenk/tAIBE/pull/41 && gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["agolubenk/tAIBE"]);

        let l = loose_repos("gh pr view https://github.com/agolubenk/tAIBE/pull/42 && gh pr merge 41", Some(41));
        assert!(l.repos.is_empty());

        let l = loose_repos("gh pr checks 41 -wR agolubenk/tAIBE && gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["agolubenk/tAIBE"]);

        let l = loose_repos("/usr/local/bin/gh pr checks 41 -R agolubenk/tAIBE && gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["agolubenk/tAIBE"]);

        let l = loose_repos("git push origin gh-pages -R a/b && gh pr merge 41", Some(41));
        assert!(l.repos.is_empty());

        let l = loose_repos("echo \"gh pr view 41 -R a/b\" && gh pr merge 41", Some(41));
        assert!(l.repos.is_empty());

        let l = loose_repos("gh pr checks 41 -R \"$REPO\" && gh pr merge 41", Some(41));
        assert!(l.repos.is_empty());
        assert!(l.problems[0].contains("подстановка"));

        let l = loose_repos("GH_REPO=$REPO gh pr merge 41", Some(41));
        assert!(l.problems[0].contains("подстановка"));

        let l = loose_repos("gh pr checks 41 -R ghe.io/o/r && gh pr merge 41", Some(41));
        assert_eq!(l.repos, vec!["ghe.io/o/r"]);

        let l = loose_repos("gh pr checks 41 -R && gh pr merge 41", Some(41));
        assert!(l.repos.is_empty());
        assert!(l.problems.is_empty());
    }

    #[test]
    fn shell_wrappers_and_line_continuation() {
        for cmd in [
            "GH_REPO=x/y \\\ngh pr merge 5",
            "GH_REPO=x/y command gh pr merge 5",
            "GH_REPO=x/y nohup gh pr merge 5",
            "GH_REPO=x/y sudo gh pr merge 5",
            "GH_REPO=x/y gh pr merge 5",
        ] {
            let f = flags(cmd);
            assert_eq!(f.pr, Some(5), "{cmd}");
            assert_eq!(f.repo.as_deref(), Some("x/y"), "{cmd}");
            assert_eq!(f.problems.repo, None, "{cmd}");
        }
        let f = flags("(gh pr checks 5 -R x/y) && gh pr merge 5");
        assert_eq!(f.repo, None);
        let f = flags("command git push origin gh-pages -R a/b && gh pr merge 5");
        assert_eq!(f.repo, None);
    }
}
