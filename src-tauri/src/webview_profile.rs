// Copyright (C) 2026 Boardx contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md at the repository root.

use std::net::IpAddr;
use std::path::{Path, PathBuf};

pub const BROWSER_PROFILE_ID: [u8; 16] = *b"BoardxWebProfile";

pub fn main_domain(host: &str) -> Result<String, String> {
    if let Some(domain) = psl::domain_str(host) {
        return Ok(domain.to_ascii_lowercase());
    }

    if host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().is_ok() {
        return Ok(host.to_ascii_lowercase());
    }

    Err("无法确定网页所属的主域名。".to_string())
}

pub fn uses_direct_connection(domain: &str) -> bool {
    matches!(domain, "taobao.com" | "lcsc.com" | "szlcsc.com")
}

pub fn window_label(domain: &str) -> String {
    format!("research-browser-{}", domain.replace('.', "_"))
}

pub fn data_directory(app_data_directory: &Path, domain: &str) -> PathBuf {
    if domain == "szlcsc.com" {
        return app_data_directory.join("lcsc-webview2");
    }

    app_data_directory
        .join("research-browser")
        .join("profiles")
        .join(domain)
}

#[cfg(test)]
mod tests {
    use super::{data_directory, main_domain, uses_direct_connection};
    use std::path::Path;

    #[test]
    fn groups_subdomains_by_registrable_domain() {
        assert_eq!(main_domain("www.szlcsc.com").unwrap(), "szlcsc.com");
        assert_eq!(main_domain("member.szlcsc.com").unwrap(), "szlcsc.com");
        assert_eq!(main_domain("login.example.co.uk").unwrap(), "example.co.uk");
    }

    #[test]
    fn keeps_different_main_domains_in_separate_profiles() {
        let app_data = Path::new("C:/Boardx");
        let first = data_directory(app_data, "example.com");
        let second = data_directory(app_data, "example.net");

        assert_ne!(first, second);
    }

    #[test]
    fn reuses_the_existing_lcsc_session_directory() {
        assert_eq!(
            data_directory(Path::new("C:/Boardx"), "szlcsc.com"),
            Path::new("C:/Boardx/lcsc-webview2")
        );
    }

    #[test]
    fn direct_connection_is_selected_by_main_domain() {
        assert!(uses_direct_connection("taobao.com"));
        assert!(uses_direct_connection("szlcsc.com"));
        assert!(!uses_direct_connection("example.com"));
    }
}
