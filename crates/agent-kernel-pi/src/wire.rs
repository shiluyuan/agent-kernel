//! Byte-delimited JSONL. Do not split on Unicode separators or decode
//! incomplete UTF-8 fragments. All reads and writes are backpressured.
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

pub const MAX: usize = 2 * 1024 * 1024;

pub async fn read(input: &mut (impl AsyncBufRead + Unpin)) -> Result<Value> {
    let mut line = Vec::new();
    loop {
        let bytes = input.fill_buf().await?;
        ensure!(!bytes.is_empty(), "unexpected EOF");
        let end = bytes.iter().position(|&b| b == b'\n');
        let n = end.unwrap_or(bytes.len());
        ensure!(line.len() + n <= MAX, "oversized protocol record");
        line.extend_from_slice(&bytes[..n]);
        input.consume(n + usize::from(end.is_some()));
        if end.is_some() {
            let record: Value = serde_json::from_slice(&line).context("invalid protocol record")?;
            ensure!(record.is_object(), "expected protocol object");
            return Ok(record);
        }
    }
}

pub async fn send(out: &mut (impl AsyncWrite + Unpin), record: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&record)?;
    ensure!(bytes.len() <= MAX, "oversized output");
    bytes.push(b'\n');
    out.write_all(&bytes).await?;
    out.flush().await?;
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn split_utf8_crlf_and_strict_eof() -> Result<()> {
    use super::*;
    use tokio::io::BufReader;
    let s = "{\"text\":\"好\u{2028}ok\u{2029}\"}\r\n{\"text\":3}";
    let mut input = BufReader::with_capacity(1, s.as_bytes());
    assert_eq!(read(&mut input).await?["text"], "好\u{2028}ok\u{2029}");
    assert!(read(&mut input).await.is_err());
    assert!(read(&mut vec![b' '; MAX + 1].as_slice()).await.is_err());
    assert!(read(&mut b"{\"bad\":\"\xff\"}\n".as_slice()).await.is_err());
    Ok(())
}
