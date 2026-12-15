//! Classify terminal hyperlinks and open them with the system handler.
//! Author: jaswtao
//! Date: 2026-12-11

use std::{
    ffi::OsStr,
    io,
    path::{Path, PathBuf},
};

const MAX_LEN: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub enum LinkReject {
    Unsupported,
    Blocked,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExternalTarget {
    Url(String),
    Path(PathBuf),
}

pub fn classify(raw: &str) -> Result<ExternalTarget, LinkReject> {
    let text = raw.trim();
    if text.is_empty()
        || text.len() > MAX_LEN
        || text.chars().any(char::is_control)
    {
        return Err(LinkReject::Unsupported);
    }
    if let Some(url) = http_url(text) {
        return Ok(ExternalTarget::Url(url));
    }
    let path = if strip_prefix_ignore_ascii_case(text, "file://").is_some() {
        platform_path(&file_url_path(text)?)?
    } else {
        platform_path(text)?
    };
    if blocked(&path) {
        return Err(LinkReject::Blocked);
    }
    Ok(ExternalTarget::Path(path))
}

pub fn open(target: &ExternalTarget) -> io::Result<()> {
    match target {
        ExternalTarget::Url(url) => launch(OsStr::new(url)),
        ExternalTarget::Path(path) => launch(vetted_path(path)?.as_os_str()),
    }
}

fn http_url(text: &str) -> Option<String> {
    let rest = strip_prefix_ignore_ascii_case(text, "https://")
        .or_else(|| strip_prefix_ignore_ascii_case(text, "http://"))?;
    if rest.is_empty()
        || text.chars().any(|ch| {
            ch.is_control()
                || ch.is_whitespace()
                || matches!(ch, '\\' | '"' | '<' | '>' | '{' | '}' | '`' | '^' | '|')
        })
    {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, host)| host)
        .unwrap_or(authority);
    if !valid_http_host_port(host_port) {
        return None;
    }
    Some(text.to_string())
}

fn valid_http_host_port(host_port: &str) -> bool {
    if host_port.is_empty() {
        return false;
    }
    if let Some(rest) = host_port.strip_prefix('[') {
        let Some((ipv6, suffix)) = rest.split_once(']') else {
            return false;
        };
        if ipv6.is_empty()
            || !ipv6.contains(':')
            || !ipv6
                .chars()
                .all(|ch| ch.is_ascii_hexdigit() || ch == ':' || ch == '.')
        {
            return false;
        }
        return suffix.is_empty() || valid_port(suffix);
    }
    let (host, port) = match host_port.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (host_port, None),
    };
    if let Some(port) = port {
        if !valid_port_digits(port) {
            return false;
        }
    }
    !host.is_empty()
        && !host.starts_with('.')
        && !host.contains(':')
        && !host.contains("..")
        && host.chars().any(|ch| ch.is_ascii_alphanumeric())
}

fn valid_port(suffix: &str) -> bool {
    suffix.strip_prefix(':').is_some_and(valid_port_digits)
}

fn valid_port_digits(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|value| value > 0)
}

fn file_url_path(text: &str) -> Result<String, LinkReject> {
    let rest = strip_prefix_ignore_ascii_case(text, "file://").ok_or(LinkReject::Unsupported)?;
    if rest.contains('?') || rest.contains('#') {
        return Err(LinkReject::Unsupported);
    }
    if let Some(after_host) = strip_prefix_ignore_ascii_case(rest, "localhost") {
        let Some(path) = after_host.strip_prefix('/') else {
            return Err(LinkReject::Unsupported);
        };
        return decode_file_path(&format!("/{path}"));
    }
    if rest.starts_with('/') {
        return decode_file_path(rest);
    }
    if let Some((host, path)) = rest.split_once('/') {
        if host.len() == 2 && host.as_bytes()[0].is_ascii_alphabetic() && host.as_bytes()[1] == b':'
        {
            return decode_file_path(&format!("{host}/{path}"));
        }
    }
    Err(LinkReject::Unsupported)
}

fn decode_file_path(text: &str) -> Result<String, LinkReject> {
    let decoded = percent_decode(text)?;
    if decoded.chars().any(char::is_control) {
        return Err(LinkReject::Unsupported);
    }
    Ok(decoded)
}

fn percent_decode(text: &str) -> Result<String, LinkReject> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return Err(LinkReject::Unsupported);
            }
            let value = u8::from_str_radix(
                std::str::from_utf8(&bytes[index + 1..index + 3]).map_err(|_| LinkReject::Unsupported)?,
                16,
            )
            .map_err(|_| LinkReject::Unsupported)?;
            if value == 0 {
                return Err(LinkReject::Unsupported);
            }
            out.push(value);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| LinkReject::Unsupported)
}

#[cfg(windows)]
fn platform_path(text: &str) -> Result<PathBuf, LinkReject> {
    let text = text
        .strip_prefix('/')
        .filter(|rest| is_drive_prefix(rest))
        .unwrap_or(text);
    let text = text.replace('/', "\\");
    if !is_drive_prefix(&text) || text[2..].contains(':') {
        return Err(LinkReject::Unsupported);
    }
    if text.chars().any(|ch| {
        ch.is_control() || matches!(ch, '<' | '>' | '"' | '|' | '?' | '*')
    }) || text.split('\\').any(|part| part == "..")
    {
        return Err(LinkReject::Unsupported);
    }
    Ok(PathBuf::from(text))
}

#[cfg(not(windows))]
fn platform_path(text: &str) -> Result<PathBuf, LinkReject> {
    if !text.starts_with('/') || text.starts_with("//") || text.split('/').any(|part| part == "..") {
        return Err(LinkReject::Unsupported);
    }
    if text.chars().any(char::is_control) {
        return Err(LinkReject::Unsupported);
    }
    Ok(PathBuf::from(text))
}

#[cfg(windows)]
fn is_drive_prefix(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn blocked(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return path.file_name().is_some();
    };
    let trimmed = name.trim_end_matches(['.', ' ']);
    let Some((_, extension)) = trimmed.rsplit_once('.') else {
        return false;
    };
    blocked_extension(&extension.to_ascii_lowercase())
}

fn blocked_extension(extension: &str) -> bool {
    matches!(
        extension,
        "exe"
            | "com"
            | "bat"
            | "cmd"
            | "scr"
            | "pif"
            | "msi"
            | "msp"
            | "lnk"
            | "js"
            | "jse"
            | "vbs"
            | "vbe"
            | "wsf"
            | "wsh"
            | "ps1"
            | "psm1"
            | "psd1"
            | "psc1"
            | "ps1xml"
            | "psc2"
            | "reg"
            | "inf"
            | "msc"
            | "dll"
            | "hta"
            | "cpl"
            | "jar"
            | "app"
            | "command"
            | "sh"
            | "bash"
            | "zsh"
            | "ksh"
            | "csh"
            | "desktop"
            | "url"
            | "scf"
            | "msix"
            | "appx"
            | "cab"
            | "gadget"
            | "msh"
            | "msh1"
            | "msh2"
            | "vb"
            | "ws"
            | "wsc"
            | "sct"
            | "appref-ms"
            | "chm"
            | "settingcontent-ms"
            | "application"
            | "shs"
            | "shb"
            | "mst"
            | "library-ms"
            | "searchconnector-ms"
            | "theme"
            | "themepack"
            | "appxbundle"
            | "msixbundle"
            | "search-ms"
            | "diagcab"
            | "website"
            | "ps2"
            | "ps2xml"
            | "mshxml"
            | "msh1xml"
            | "msh2xml"
            | "jnlp"
            | "iso"
            | "img"
            | "vhd"
            | "vhdx"
            | "tool"
            | "workflow"
            | "terminal"
            | "pkg"
    )
}

fn vetted_path(path: &Path) -> io::Result<PathBuf> {
    let canonical = dunce::canonicalize(path)?;
    if canonical_is_remote(&canonical) || blocked(&canonical) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsupported path",
        ));
    }
    let metadata = canonical.metadata()?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "unsupported path"));
    }
    if executable_file(&metadata) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsupported path",
        ));
    }
    Ok(canonical)
}

fn executable_file(metadata: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        return metadata.is_file() && metadata.permissions().mode() & 0o111 != 0;
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        false
    }
}

fn canonical_is_remote(path: &Path) -> bool {
    let text = path.to_string_lossy();
    if text.starts_with("//") {
        return true;
    }
    let Some(rest) = text.strip_prefix(r"\\?\") else {
        return text.starts_with(r"\\");
    };
    if strip_prefix_ignore_ascii_case(rest, r"UNC\").is_some() {
        return true;
    }
    rest.starts_with(r"\\") || rest.starts_with("//")
}

fn strip_prefix_ignore_ascii_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let mut rest = text.chars();
    for expected in prefix.chars() {
        let actual = rest.next()?;
        if !actual.eq_ignore_ascii_case(&expected) {
            return None;
        }
    }
    Some(rest.as_str())
}

#[cfg(windows)]
fn launch(target: &OsStr) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    // ShellExecuteW may invoke COM shell extensions or UWP handlers on worker threads.
    let com_hr = unsafe {
        CoInitializeEx(
            std::ptr::null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    };
    let _com_guard = ComGuard(com_hr >= 0);

    let operation: Vec<u16> = OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let file: Vec<u16> = target.encode_wide().chain(std::iter::once(0)).collect();
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    } as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(io::Error::other(format!("open failed ({code})")))
    }
}

#[cfg(not(windows))]
fn launch(target: &OsStr) -> io::Result<()> {
    let program = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program).arg(target).spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn path(target: ExternalTarget) -> String {
        match target {
            ExternalTarget::Path(path) => path.to_string_lossy().replace('/', "\\"),
            ExternalTarget::Url(url) => panic!("expected a path, got {url}"),
        }
    }

    #[test]
    fn https_links_keep_the_query() {
        let url = "https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=abc&user_code=NALN-JMBR";
        match classify(url).unwrap() {
            ExternalTarget::Url(value) => assert_eq!(value, url),
            ExternalTarget::Path(path) => panic!("expected a url, got {}", path.display()),
        }
        assert_eq!(classify("javascript:alert(1)"), Err(LinkReject::Unsupported));
        assert_eq!(classify("https://example.com/a\\b"), Err(LinkReject::Unsupported));
        assert_eq!(classify("https://"), Err(LinkReject::Unsupported));
        assert_eq!(classify("https://:80/a"), Err(LinkReject::Unsupported));
        assert_eq!(classify("http://user@:80/a"), Err(LinkReject::Unsupported));
        assert_eq!(classify("https://example.com:abc/a"), Err(LinkReject::Unsupported));
        assert_eq!(classify("https://example.com:99999/a"), Err(LinkReject::Unsupported));
        assert_eq!(
            classify("https://example.com:8443/a").unwrap(),
            ExternalTarget::Url("https://example.com:8443/a".to_string())
        );
        assert_eq!(
            classify("https://[::1]:8443/a").unwrap(),
            ExternalTarget::Url("https://[::1]:8443/a".to_string())
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_file_links_open_documents_and_refuse_programs() {
        assert_eq!(
            path(classify(r"file:///C:/Users/a%20b.png").unwrap()),
            r"C:\Users\a b.png"
        );
        assert_eq!(
            path(classify(r"file://localhost/C:/Temp/auth-qr.png").unwrap()),
            r"C:\Temp\auth-qr.png"
        );
        assert_eq!(
            path(classify(r"C:\Users\demo\AppData\Local\Temp\feishu-1210\auth-qr.png").unwrap()),
            r"C:\Users\demo\AppData\Local\Temp\feishu-1210\auth-qr.png"
        );
        assert_eq!(
            classify(r"file:///C:/Users/note.txt?raw=1"),
            Err(LinkReject::Unsupported)
        );
        assert_eq!(
            classify(r"file:///C:/Users/note.txt#section"),
            Err(LinkReject::Unsupported)
        );
        assert_eq!(classify(r"C:\Users\.bat"), Err(LinkReject::Blocked));
        assert_eq!(
            classify(r"file:///C:/Windows/System32/calc.exe"),
            Err(LinkReject::Blocked)
        );
        assert_eq!(
            classify(r"file:///C:/Users/a.png%2Eexe"),
            Err(LinkReject::Blocked)
        );
        assert_eq!(
            classify(r"file:///C:/Users/foo/../../Windows/calc.exe"),
            Err(LinkReject::Unsupported)
        );
        assert_eq!(classify(r"file://evil/share/a.png"), Err(LinkReject::Unsupported));
        assert_eq!(classify(r"\\server\share\a.png"), Err(LinkReject::Unsupported));
        assert_eq!(classify(r"C:\Users\run.bat "), Err(LinkReject::Blocked));
        assert_eq!(classify(r"C:\Users\help.chm"), Err(LinkReject::Blocked));
        assert_eq!(
            classify(r"C:\Users\open.settingcontent-ms"),
            Err(LinkReject::Blocked)
        );
        assert_eq!(classify(r"C:\Users\theme.themepack"), Err(LinkReject::Blocked));
    }

    #[cfg(not(windows))]
    #[test]
    fn posix_file_links_open_documents_and_refuse_programs() {
        assert_eq!(
            classify("file:///tmp/a%20b.png").unwrap(),
            ExternalTarget::Path(PathBuf::from("/tmp/a b.png"))
        );
        assert_eq!(
            classify("file://localhost/tmp/auth-qr.png").unwrap(),
            ExternalTarget::Path(PathBuf::from("/tmp/auth-qr.png"))
        );
        assert_eq!(
            classify("/tmp/auth-qr.png").unwrap(),
            ExternalTarget::Path(PathBuf::from("/tmp/auth-qr.png"))
        );
        assert_eq!(
            classify("//server/share/a.png"),
            Err(LinkReject::Unsupported)
        );
        assert_eq!(
            classify("/tmp/../etc/passwd"),
            Err(LinkReject::Unsupported)
        );
        assert_eq!(
            classify("file://C:/tmp/a.png"),
            Err(LinkReject::Unsupported)
        );
        assert_eq!(classify("/tmp/run.sh"), Err(LinkReject::Blocked));
        assert_eq!(classify("/tmp/run.tool"), Err(LinkReject::Blocked));
    }

    #[test]
    fn extended_drive_paths_are_local_and_unc_paths_are_remote() {
        assert!(!canonical_is_remote(Path::new(r"\\?\C:\Users\a\photo.png")));
        assert!(!canonical_is_remote(Path::new(r"C:\Users\a\photo.png")));
        assert!(canonical_is_remote(Path::new(r"\\?\UNC\server\share\a.png")));
        assert!(canonical_is_remote(Path::new(r"\\server\share\a.png")));
        assert!(canonical_is_remote(Path::new("//server/share/a.png")));
    }

    #[test]
    fn shortcut_like_extensions_stay_blocked() {
        for extension in [
            "chm",
            "settingcontent-ms",
            "application",
            "shs",
            "shb",
            "mst",
            "library-ms",
            "searchconnector-ms",
            "theme",
            "themepack",
            "appxbundle",
            "msixbundle",
            "search-ms",
            "diagcab",
            "website",
            "ps2",
            "ps2xml",
            "mshxml",
            "msh1xml",
            "msh2xml",
            "jnlp",
            "iso",
            "img",
            "vhd",
            "vhdx",
            "tool",
            "workflow",
            "terminal",
            "pkg",
        ] {
            assert!(blocked_extension(extension), "{extension}");
        }
    }

    #[test]
    fn canonical_files_open_and_executables_do_not() {
        let dir = std::env::temp_dir().join(format!("orbyte-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let note = dir.join("note.txt");
        std::fs::write(&note, b"ok").unwrap();
        assert!(vetted_path(&note).unwrap().ends_with("note.txt"));
        assert!(vetted_path(&dir).unwrap().ends_with(dir.file_name().unwrap()));

        let exe = dir.join("run.exe");
        std::fs::write(&exe, b"MZ").unwrap();
        assert_eq!(
            vetted_path(&exe).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );

        #[cfg(windows)]
        {
            let link = dir.join("photo.png");
            // Symlinks need an extra privilege. The executable above still refuses after canonicalize.
            if std::os::windows::fs::symlink_file(&exe, &link).is_ok() {
                assert_eq!(
                    vetted_path(&link).unwrap_err().kind(),
                    io::ErrorKind::PermissionDenied
                );
            }
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = dir.join("tool");
            std::fs::write(&script, b"#!/bin/sh\n").unwrap();
            let mut permissions = std::fs::metadata(&script).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&script, permissions.clone()).unwrap();
            assert_eq!(
                vetted_path(&script).unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
            permissions.set_mode(0o644);
            std::fs::set_permissions(&script, permissions).unwrap();
            assert!(vetted_path(&script).is_ok());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
