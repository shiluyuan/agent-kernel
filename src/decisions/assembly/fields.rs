//! Keep v1 export order, optionality and defaults in the same description
//! used for both input projection and normalization.
use super::LEVELS;
pub(super) const KINDS: &[&str] = &["workspace", "repository", "file", "dataset", "sandbox"];

pub(super) enum Rule {
    Text(usize),
    Optional(usize),
    Backend,
    ResourceKind,
    Choice(&'static [&'static str]),
    RequiredChoice(&'static [&'static str], &'static str),
    Flag,
    Revision,
    List(&'static [&'static str]),
    Rows(&'static str, usize),
    Object(&'static str),
}

pub(super) fn fields(name: &str) -> &'static [(&'static str, Rule)] {
    use Rule::*;
    match name {
        "bundle" => &[
            (
                "kind",
                RequiredChoice(&["agent-kernel.agent-bundle"], "Invalid agent bundle kind"),
            ),
            (
                "schemaVersion",
                RequiredChoice(
                    &["agent.bundle/v1"],
                    "Unsupported agent bundle schemaVersion",
                ),
            ),
            ("id", Text(256)),
            ("version", Text(64)),
            ("displayName", Text(128)),
            ("description", Optional(4096)),
            ("profile", Object("profile")),
            ("capabilities", Object("capabilities")),
            ("resources", Rows("resource", 64)),
            ("permissions", Object("permissions")),
            ("events", Object("events")),
            ("triggers", Rows("trigger", 64)),
            ("compatibility", Object("compatibility")),
        ],
        "profile" => &[
            ("backend", Backend),
            ("transport", Optional(64)),
            ("harnessRef", Optional(512)),
            (
                "sessionStrategy",
                Choice(&["shared", "session", "ephemeral"]),
            ),
            ("resumeMode", Choice(&["native", "none", "replay"])),
            ("agentRef", Optional(256)),
            ("workspaceRef", Text(256)),
            ("policyRef", Text(256)),
            ("credentialRef", Optional(256)),
            ("model", Optional(256)),
            ("modelRef", Optional(256)),
            ("providerRef", Optional(256)),
            ("reasoningEffort", Optional(256)),
            ("modeId", Optional(256)),
            ("requiredCapabilities", List(&["stream"])),
            ("capabilities", List(&[])),
        ],
        "runtime" => &[
            ("backend", Backend),
            // Harness metadata is descriptive and transport-neutral. Rust
            // validates the values here while the Worker receives only the
            // legacy execution fields after continuation projection.
            ("transport", Optional(64)),
            ("harnessRef", Optional(512)),
            (
                "sessionStrategy",
                Choice(&["shared", "session", "ephemeral"]),
            ),
            ("resumeMode", Choice(&["native", "none", "replay"])),
            ("sessionId", Text(512)),
            ("agentRef", Optional(512)),
            ("workspaceRef", Text(512)),
            ("policyRef", Text(512)),
            ("credentialRef", Optional(512)),
            ("modelRef", Optional(512)),
            ("providerRef", Optional(512)),
            ("model", Optional(512)),
            ("reasoningEffort", Choice(LEVELS)),
            ("modeId", Optional(512)),
            ("skills", List(&[])),
            ("botRef", Optional(512)),
            ("extensions", List(&[])),
            ("extensionRevision", Revision),
            ("requiredCapabilities", List(&["stream"])),
            // Product-facing alias. Normalization folds this into
            // requiredCapabilities so the Worker keeps one canonical field.
            ("capabilities", List(&[])),
            ("tools", Rows("tool", 256)),
        ],
        "resource" => &[
            ("kind", ResourceKind),
            ("ref", Text(512)),
            (
                "access",
                RequiredChoice(
                    &["read_only", "read_write"],
                    "Unsupported session resource access",
                ),
            ),
            ("revision", Optional(256)),
        ],
        "tool" => &[
            ("name", Text(256)),
            (
                "transport",
                RequiredChoice(
                    &["callback", "mcp"],
                    "Invalid runtime profile tool transport",
                ),
            ),
        ],
        "capabilities" => &[
            ("tools", Rows("tool", 256)),
            ("skills", List(&[])),
            ("extensions", List(&[])),
        ],
        "permissions" => &[
            ("approvalMode", Choice(&["never", "on-risk", "always"])),
            ("allow", List(&[])),
        ],
        "events" => &[
            ("detail", Choice(&["compact", "full"])),
            ("persist", Choice(&["none", "ndjson"])),
        ],
        "trigger" => &[
            ("type", Text(256)),
            ("ref", Optional(256)),
            ("enabled", Flag),
        ],
        "compatibility" => &[("kernel", Optional(64)), ("uiKit", Optional(64))],
        _ => unreachable!("unknown internal shape"),
    }
}
