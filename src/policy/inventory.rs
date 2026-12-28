//! Offline inventory checks. Adapters keep all paths, credentials, resource
//! identifiers, schemas and executable handles local. Runtime authorization
//! remains mandatory, even after a successful preview.

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Access {
    ReadOnly,
    ReadWrite,
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
#[repr(u8)]
pub enum Availability {
    Available,
    Missing,
    RevisionMismatch,
    ReadOnly,
}

pub fn check(request: Access, grant: Option<Access>, revision_matches: bool) -> Availability {
    match grant {
        None => Availability::Missing,
        Some(_) if !revision_matches => Availability::RevisionMismatch,
        Some(Access::ReadOnly) if request == Access::ReadWrite => Availability::ReadOnly,
        _ => Availability::Available,
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn resource_access(found: bool, write: bool, writable: bool, revision: bool) -> u8 {
    let access = |v| {
        if v {
            Access::ReadWrite
        } else {
            Access::ReadOnly
        }
    };
    check(access(write), found.then_some(access(writable)), revision) as u8
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn mcp_readonly(
    read_only: bool,
    destructive: bool,
    object: bool,
    required_approved: bool,
    fields_match: bool,
) -> bool {
    read_only && !destructive && object && required_approved && fields_match
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grants_do_not_expand_by_matching_only_the_revision() {
        use Access::*;
        assert_eq!(
            check(ReadWrite, Some(ReadOnly), true),
            Availability::ReadOnly
        );
        assert_eq!(
            check(ReadOnly, Some(ReadWrite), false),
            Availability::RevisionMismatch
        );
        assert_eq!(check(ReadOnly, None, false), Availability::Missing);
        assert_eq!(
            check(ReadOnly, Some(ReadWrite), true),
            Availability::Available
        );
    }

    #[test]
    fn no_read_only_call_without_matching_schema_and_hints() {
        for mask in 0..32 {
            let bit = |i| mask & (1 << i) != 0;
            assert_eq!(
                mcp_readonly(bit(0), bit(1), bit(2), bit(3), bit(4)),
                mask == 29
            );
        }
    }
}
