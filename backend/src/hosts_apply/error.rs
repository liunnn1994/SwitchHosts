//! Apply-time error type.
//!

#[derive(Debug, thiserror::Error)]
pub enum HostsApplyError {
    /// Cannot write the system hosts file via the elevation helper
    /// because the system policy refused the action — Linux pkexec
    /// returns exit 127 here. Renderer maps this to its existing
    /// `no_access` branch.
    ///
    /// `#[allow(dead_code)]` because the macOS path doesn't
    /// construct it (osascript only reports success / cancelled /
    /// io), and we can't conditionally enable variants per target
    /// without #[cfg] noise on every match arm.
    #[allow(dead_code)]
    #[error("no access: {message}")]
    NoAccess { message: String },

    /// The system file no longer matches the content being compensated.
    #[error("system hosts changed since the apply")]
    ContentChanged,

    /// User dismissed the OS authentication prompt.
    #[error("cancelled")]
    Cancelled,

    /// Filesystem / process error from a step that should normally
    /// succeed: temp file write, copy, chmod, exit code from
    /// osascript/pkexec/UAC helper.
    #[error("io: {message}")]
    Io { message: String },
}
