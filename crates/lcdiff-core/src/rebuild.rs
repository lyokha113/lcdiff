//! Path rules for telling a rebuilt archive from a changed one.

use std::collections::BTreeMap;

/// Entries every build rewrites, whether or not the code changed.
pub fn is_build_metadata(path: &str) -> bool {
    let upper = path.to_ascii_uppercase();
    let Some(name) = upper.strip_prefix("META-INF/") else {
        return false;
    };
    matches!(name, "MANIFEST.MF" | "INDEX.LIST")
        || name.starts_with("MAVEN/")
        || (!name.contains('/')
            && [".SF", ".RSA", ".DSA", ".EC"]
                .iter()
                .any(|extension| name.ends_with(extension)))
}

/// The top-level class that `path` is compiled into, or `path` itself when it is
/// not an inner class. `exists` reports whether an entry is present: a `$` is
/// also legal in a top-level name.
pub fn outer_class(path: &str, exists: impl Fn(&str) -> bool) -> String {
    let name_start = path.rfind('/').map_or(0, |index| index + 1);
    if path.ends_with(".class") {
        for (index, _) in path[name_start..].match_indices('$') {
            let outer = format!("{}.class", &path[..name_start + index]);
            if exists(&outer) {
                return outer;
            }
        }
    }
    path.to_owned()
}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct RenamedArchives {
    /// `(left, right)` paths that differ only by version.
    pub pairs: Vec<(String, String)>,
    /// Candidates that could pair in more than one way.
    pub ambiguous: Vec<(Vec<String>, Vec<String>)>,
}

/// Pair archives present on one side only whose names differ only by version.
pub fn pair_renamed_archives<'a>(
    only_left: impl IntoIterator<Item = &'a str>,
    only_right: impl IntoIterator<Item = &'a str>,
) -> RenamedArchives {
    let mut candidates = BTreeMap::<String, (Vec<String>, Vec<String>)>::new();
    for path in only_left {
        let entry = candidates.entry(versionless(path)).or_default();
        entry.0.push(path.to_owned());
    }
    for path in only_right {
        let entry = candidates.entry(versionless(path)).or_default();
        entry.1.push(path.to_owned());
    }
    let mut renamed = RenamedArchives::default();
    for (left, right) in candidates.into_values() {
        match (left.as_slice(), right.as_slice()) {
            ([], _) | (_, []) => {}
            ([left], [right]) => renamed.pairs.push((left.clone(), right.clone())),
            _ => renamed.ambiguous.push((left, right)),
        }
    }
    renamed
}

/// `lib/foo-1.2-SNAPSHOT.jar` and `lib/foo.jar` both become `lib/foo.jar`. A
/// version in the middle leaves a mark, so `foo-1.0-sources` stays apart from
/// `foo-1.0`, and `log4j-1.2-api` from `log4j-api`.
fn versionless(path: &str) -> String {
    let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
    let (stem, extension) = name.rsplit_once('.').unwrap_or((name, ""));
    let mut parts = Vec::new();
    for (index, part) in stem.split(['-', '_']).enumerate() {
        if index > 0 && is_version_part(part) {
            if parts.last() != Some(&"#") {
                parts.push("#");
            }
        } else {
            parts.push(part);
        }
    }
    if parts.last() == Some(&"#") {
        parts.pop();
    }
    format!("{folder}/{}.{extension}", parts.join("-"))
}

fn is_version_part(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    let word = lower.trim_end_matches(|character: char| character.is_ascii_digit());
    lower.starts_with(|character: char| character.is_ascii_digit())
        || matches!(
            word,
            "snapshot" | "release" | "final" | "ga" | "sp" | "rc" | "cr" | "alpha" | "beta"
        )
        || (matches!(word, "m" | "v") && word.len() < lower.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_metadata_covers_manifests_and_signatures_only() {
        for path in [
            "META-INF/MANIFEST.MF",
            "META-INF/maven/g/a/pom.properties",
            "META-INF/APP.SF",
            "META-INF/APP.RSA",
        ] {
            assert!(is_build_metadata(path), "{path}");
        }
        for path in [
            "META-INF/services/java.sql.Driver",
            "META-INF/versions/9/A.class",
            "app/MANIFEST.MF",
        ] {
            assert!(!is_build_metadata(path), "{path}");
        }
    }

    #[test]
    fn inner_classes_belong_to_an_outer_class_that_exists() {
        let exists = |path: &str| matches!(path, "p/A.class" | "p/B$C.class");
        assert_eq!(outer_class("p/A$1.class", exists), "p/A.class");
        assert_eq!(outer_class("p/A$In$2.class", exists), "p/A.class");
        assert_eq!(outer_class("p/B$C$1.class", exists), "p/B$C.class");
        assert_eq!(outer_class("p/$Proxy.class", exists), "p/$Proxy.class");
        assert_eq!(outer_class("p/A$1.txt", exists), "p/A$1.txt");
    }

    #[test]
    fn pairs_archives_that_differ_only_by_version() {
        let renamed = pair_renamed_archives(
            [
                "HSIFOServer-SNAPSHOT.jar",
                "lib/util-1.4.0-20261201.101500-3.jar",
                "lib/only-left.jar",
                "lib/log4j-1.2-api-2.17.jar",
                "lib/foo-1.0-sources.jar",
            ],
            [
                "HSIFOServer.jar",
                "lib/util-1.5.0-RC1.jar",
                "lib/log4j-api-2.17.jar",
                "lib/foo-1.1.jar",
                "other/only-left-2.jar",
            ],
        );
        assert_eq!(
            renamed.pairs,
            [
                (
                    "HSIFOServer-SNAPSHOT.jar".to_owned(),
                    "HSIFOServer.jar".to_owned()
                ),
                (
                    "lib/util-1.4.0-20261201.101500-3.jar".to_owned(),
                    "lib/util-1.5.0-RC1.jar".to_owned()
                ),
            ]
        );
        assert!(renamed.ambiguous.is_empty());
    }

    #[test]
    fn reports_ambiguous_names_instead_of_guessing() {
        let renamed = pair_renamed_archives(["a-1.jar", "a-2.jar"], ["a-3.jar"]);
        assert!(renamed.pairs.is_empty());
        assert_eq!(
            renamed.ambiguous,
            [(
                vec!["a-1.jar".to_owned(), "a-2.jar".to_owned()],
                vec!["a-3.jar".to_owned()]
            )]
        );
    }
}
