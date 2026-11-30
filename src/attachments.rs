use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Attachment {
    Text {
        label: String,
        text: String,
    },
    Image {
        #[serde(rename = "mediaType")]
        media_type: String,
        data: String,
    },
}
impl Attachment {
    pub fn image(&self) -> Option<(&str, &str)> {
        match self {
            Self::Image { media_type, data } => Some((media_type, data)),
            _ => None,
        }
    }
    pub fn block(&self) -> Value {
        match self {
            Self::Text { label, text } => json!({"type":"text","text":format!("{label}\n{text}")}),
            Self::Image { media_type, data } => {
                json!({"type":"image","mimeType":media_type,"data":data})
            }
        }
    }
}
pub fn validate(items: &[Attachment]) -> Result<()> {
    ensure!(items.len() <= 8, "too many attachments");
    let mut bytes = 0;
    for item in items {
        if let Attachment::Text { label, text } = item {
            ensure!(
                !label.trim().is_empty()
                    && label.chars().count() <= 512
                    && !text.is_empty()
                    && text.chars().count() <= 65536,
                "invalid text attachment"
            );
        }
        if let Some((mime, data)) = item.image() {
            bytes += data.len();
            ensure!(bytes <= 1024 * 1024, "combined inline image limit exceeded");
            let raw = STANDARD.decode(data)?;
            let matches = match mime {
                "image/png" => raw.starts_with(b"\x89PNG\r\n\x1a\n"),
                "image/jpeg" => raw.starts_with(&[0xff, 0xd8, 0xff]),
                "image/webp" => raw.starts_with(b"RIFF") && raw.get(8..12) == Some(b"WEBP"),
                _ => false,
            };
            ensure!(
                matches,
                "image content does not match its declared media type"
            );
        }
    }
    Ok(())
}
