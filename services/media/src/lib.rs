//! Shared code for the switch-tv media services.

/// Whether a broadcast name carries the `.hang` suffix, which tells players to
/// read it with the hang catalog format.
pub fn is_hang_broadcast(name: &str) -> bool {
    name.strip_suffix(".hang")
        .is_some_and(|stem| !stem.is_empty() && !stem.ends_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_hang_broadcasts() {
        assert!(is_hang_broadcast("test.hang"));
        assert!(is_hang_broadcast("room/alice.hang"));
        assert!(!is_hang_broadcast("test.msf"));
        assert!(!is_hang_broadcast("room/.hang"));
        assert!(!is_hang_broadcast(".hang"));
    }
}
