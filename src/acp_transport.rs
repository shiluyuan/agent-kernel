use crate::{process::Pipes, wire};
use agent_client_protocol::ByteStreams;
use tokio::{
    io::{AsyncWriteExt, DuplexStream, duplex},
    process::ChildStdin,
    task::JoinHandle,
};
use tokio_util::compat::{Compat, TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};
pub struct Reader(JoinHandle<()>);
impl Drop for Reader {
    fn drop(&mut self) {
        self.0.abort();
    }
}
/// Bound the native line before passing it to the SDK's JSON decoder.
pub fn bounded(
    mut p: Pipes,
) -> (
    ByteStreams<Compat<ChildStdin>, Compat<DuplexStream>>,
    Reader,
) {
    let (mut forward, read) = duplex(65536);
    let task = tokio::spawn(async move {
        while let Ok(Some(frame)) = wire::read_frame(&mut p.output).await {
            let Ok(mut bytes) = serde_json::to_vec(&frame) else {
                break;
            };
            bytes.push(b'\n');
            if forward.write_all(&bytes).await.is_err() {
                break;
            }
        }
    });
    (
        ByteStreams::new(p.input.compat_write(), read.compat()),
        Reader(task),
    )
}
