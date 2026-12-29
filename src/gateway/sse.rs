//! Incremental event-stream framing. Only a blank line dispatches an event.

use anyhow::{Context, Result, bail, ensure};

const INVALID_UTF8: &str = "invalid UTF-8 in SSE stream";
const BOM: &[u8] = b"\xef\xbb\xbf";

#[derive(Debug, PartialEq, Eq)]
pub struct Event {
    pub name: Option<String>,
    pub data: String,
}

pub struct Decoder {
    frame_limit: usize,
    remaining: usize,
    at_start: bool,
    after_cr: bool,
    line: Vec<u8>,
    validated: usize,
    name: Option<String>,
    data: Option<String>,
    closed: bool,
}

impl Decoder {
    /// Bound each line (excluding its terminator) and joined data in bytes.
    /// The stream limit counts all input bytes, including comments and BOM.
    /// Use usize::MAX for an unmetered stream.
    pub fn new(frame_limit: usize, stream_limit: usize) -> Self {
        Self {
            frame_limit,
            remaining: stream_limit,
            at_start: true,
            after_cr: false,
            line: Vec::new(),
            validated: 0,
            name: None,
            data: None,
            closed: false,
        }
    }

    /// Accept arbitrary byte chunks. A decoding error closes the stream.
    pub fn feed(&mut self, mut chunk: &[u8]) -> Result<Vec<Event>> {
        let mut events = Vec::new();
        while let Some(event) = self.next_event(&mut chunk)? {
            events.push(event);
        }
        Ok(events)
    }

    /// Dispatch as soon as the event is complete. The consumer can stop at
    /// a terminal event without parsing or charging for later network bytes.
    pub(super) fn next_event(&mut self, chunk: &mut &[u8]) -> Result<Option<Event>> {
        ensure!(!self.closed, "SSE decoder closed");
        let result = self.decode(chunk);
        self.closed = result.is_err();
        result
    }

    fn decode(&mut self, chunk: &mut &[u8]) -> Result<Option<Event>> {
        let bytes = *chunk;
        let limit = bytes.len().min(self.remaining);
        for (i, &byte) in bytes[..limit].iter().enumerate() {
            // CR ends the line immediately, even if its optional LF arrives later.
            let was_cr = self.after_cr;
            self.after_cr = byte == b'\r';
            if was_cr && byte == b'\n' {
                continue;
            }
            if matches!(byte, b'\r' | b'\n') {
                let event = self.consume_line()?;
                self.line.clear();
                self.validated = 0;
                self.at_start = false;
                if event.is_some() {
                    *chunk = &bytes[i + 1..];
                    if self.remaining != usize::MAX {
                        self.remaining -= i + 1;
                    }
                    return Ok(event);
                }
                continue;
            }

            if self.at_start && BOM.get(self.line.len()) == Some(&byte) {
                if self.line.len() + 1 == BOM.len() {
                    self.line.clear();
                    self.at_start = false;
                } else {
                    self.line.push(byte);
                }
                continue;
            }
            self.at_start = false;
            ensure!(
                self.line.len() < self.frame_limit,
                "SSE line exceeds byte limit"
            );
            self.line.push(byte);
        }

        ensure!(limit == bytes.len(), "SSE stream exceeds byte limit");
        if self.remaining != usize::MAX {
            self.remaining -= limit;
        }
        *chunk = &[];
        // Revisit at most three incomplete UTF-8 bytes on the next feed.
        match std::str::from_utf8(&self.line[self.validated..]) {
            Ok(_) => self.validated = self.line.len(),
            Err(err) if err.error_len().is_none() => self.validated += err.valid_up_to(),
            Err(_) => bail!(INVALID_UTF8),
        }
        Ok(None)
    }

    fn consume_line(&mut self) -> Result<Option<Event>> {
        let line = std::str::from_utf8(&self.line).context(INVALID_UTF8)?;
        if line.is_empty() {
            let name = self.name.take();
            return Ok(self.data.take().map(|data| Event { name, data }));
        }

        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => self.name = (!value.is_empty()).then(|| value.to_owned()),
            "data" => {
                let join = self.data.is_some();
                let data = self.data.get_or_insert_with(String::new);
                ensure!(
                    value.len() + usize::from(join) <= self.frame_limit - data.len(),
                    "SSE event data exceeds byte limit"
                );
                if join {
                    data.push('\n');
                }
                data.push_str(value);
            }
            _ => {} // Comments and fields outside the Event interface.
        }
        Ok(None)
    }

    /// EOF never substitutes for a blank line. Discard any pending event,
    /// but reject a truncated UTF-8 sequence even in an unterminated line.
    pub fn finish(&mut self) -> Result<Vec<Event>> {
        ensure!(!self.closed, "SSE decoder closed");
        self.closed = true;
        ensure!(self.validated == self.line.len(), INVALID_UTF8);
        self.line = Vec::new();
        self.name = None;
        self.data = None;
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(name: Option<&str>, data: &str) -> Event {
        Event {
            name: name.map(str::to_owned),
            data: data.to_owned(),
        }
    }

    #[test]
    fn all_byte_boundaries_preserve_bom_utf8_and_line_endings() {
        let input = concat!(
            "\u{feff}: ping\r\n\r\n",
            "event: old\revent: 更新\ndata: 一🌍\r\n",
            ": keepalive\rdata:  x:y \r\r",
            "data:\u{feff}z\n\n",
        )
        .as_bytes();
        let expected = [event(Some("更新"), "一🌍\n x:y "), event(None, "\u{feff}z")];
        for split in 0..=input.len() {
            let mut decoder = Decoder::new(32, input.len());
            let mut events = decoder.feed(&input[..split]).unwrap();
            events.extend(decoder.feed(&[]).unwrap());
            events.extend(decoder.feed(&input[split..]).unwrap());
            events.extend(decoder.finish().unwrap());
            assert_eq!(events, expected, "split at byte {split}");
        }

        let mut decoder = Decoder::new(32, usize::MAX);
        let mut events = Vec::new();
        for byte in input.chunks(1) {
            events.extend(decoder.feed(byte).unwrap());
        }
        assert_eq!(events, expected);
    }

    #[test]
    fn cr_dispatches_immediately_and_optional_lf_is_consumed_once() {
        let mut decoder = Decoder::new(16, usize::MAX);
        assert!(decoder.feed(b"data:x\r").unwrap().is_empty());
        assert!(decoder.feed(b"\n").unwrap().is_empty());
        assert_eq!(decoder.feed(b"\r").unwrap(), [event(None, "x")]);
        assert_eq!(decoder.feed(b"\ndata:y\r\r").unwrap(), [event(None, "y")]);
        assert!(decoder.finish().unwrap().is_empty());
    }

    #[test]
    fn empty_data_is_distinct_from_no_data_and_names_reset() {
        let mut decoder = Decoder::new(16, usize::MAX);
        let input = b"event:x\n:ping\nid:1\nretry:1\n\ndata\n\nevent:y\nevent:\ndata:\ndata:\t\n\n";
        assert_eq!(
            decoder.feed(input).unwrap(),
            [event(None, ""), event(None, "\n\t")]
        );
    }

    #[test]
    fn eof_does_not_complete_an_event() {
        for tail in [
            "",
            "data:tail",
            "data:tail\n",
            "data:tail\r\n",
            "data:tail\n:ping",
        ] {
            let mut decoder = Decoder::new(16, usize::MAX);
            let input = format!("data:ok\n\n{tail}");
            assert_eq!(decoder.feed(input.as_bytes()).unwrap(), [event(None, "ok")]);
            assert!(decoder.finish().unwrap().is_empty());
            assert!(decoder.feed(b"\n").is_err());
        }

        let mut empty = Decoder::new(0, 0);
        assert!(empty.feed(&[]).unwrap().is_empty());
        assert!(empty.finish().unwrap().is_empty());
    }

    #[test]
    fn invalid_utf8_is_rejected_without_echoing_input() {
        for input in [
            b"data:secret\xff".as_slice(),
            b":secret\xf0\n",
            b"secret\x80\r\n",
        ] {
            let mut decoder = Decoder::new(64, usize::MAX);
            let error = decoder.feed(input).unwrap_err();
            assert_eq!(error.to_string(), INVALID_UTF8);
            assert!(!format!("{error:#}").contains("secret"));
            assert!(decoder.feed(b"data:x\n\n").is_err());
        }

        let mut decoder = Decoder::new(64, usize::MAX);
        assert!(decoder.feed(b"data:secret\xf0\x9f").unwrap().is_empty());
        assert_eq!(decoder.finish().unwrap_err().to_string(), INVALID_UTF8);
    }

    #[test]
    fn line_limit_counts_bytes_even_for_comments_and_incomplete_lines() {
        let mut decoder = Decoder::new(7, usize::MAX);
        assert_eq!(
            decoder.feed("\u{feff}data:é\n\n".as_bytes()).unwrap(),
            [event(None, "é")]
        );
        assert!(decoder.feed(b":123456").unwrap().is_empty());
        assert!(decoder.feed(b"7").is_err());
    }

    #[test]
    fn data_limit_includes_joined_newlines_and_resets_per_event() {
        let mut decoder = Decoder::new(8, usize::MAX);
        let exact = b"data:abc\ndata:def\ndata\n";
        assert!(decoder.feed(exact).unwrap().is_empty());
        assert_eq!(decoder.feed(b"\n").unwrap(), [event(None, "abc\ndef\n")]);
        assert!(decoder.feed(exact).unwrap().is_empty());
        assert!(decoder.feed(b"data\n").is_err());
    }

    #[test]
    fn stream_limit_includes_bom_heartbeats_and_delimiters() {
        let mut decoder = Decoder::new(8, 14);
        assert!(decoder.feed(BOM).unwrap().is_empty());
        assert!(decoder.feed(b":\r\n").unwrap().is_empty());
        assert_eq!(decoder.feed(b"data:x\n\n").unwrap(), [event(None, "x")]);
        assert!(decoder.feed(b"\n").is_err());
    }
}
