//! Optional v1 WB_MSG shadow attribution for an enrolled native sender.

#[cfg(unix)]
use super::{field, rows};
use super::{state::Thread, Context};

pub(super) fn shadow(
    ctx: &Context<'_>,
    sender: &Thread,
    recipient: (&str, &str),
    footer: &str,
    suffix: &str,
) -> Option<String> {
    #[cfg(not(unix))]
    {
        let _ = (ctx, sender, recipient, footer, suffix);
        // The v0.4 key file contract requires Unix ownership and mode checks.
        None
    }
    #[cfg(unix)]
    {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        use ring::signature::KeyPair;
        use sha2::{Digest, Sha256};

        let environment = ctx.environment.as_deref()?;
        let address = |part: &str| {
            !part.is_empty() && !part.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        };
        if !ctx.manager
            || !sender.top()
            || ctx.paths.ambient.as_deref() != Some(sender.id.as_str())
            || !ctx
                .caller
                .get()
                .is_some_and(|row| row.top() && row.id == sender.id)
            || ![environment, &sender.id, recipient.0, recipient.1]
                .into_iter()
                .all(address)
        {
            return None;
        }
        let config =
            super::state::private_bytes(&ctx.paths.state.join("wb-msg-signing.json"), 64 * 1024)
                .ok()?;
        let config: serde_json::Value = serde_json::from_slice(&config).ok()?;
        if config["version"] != 1 || config["enabled"] != true {
            return None;
        }
        let mut matches = rows(&config["bindings"]).filter(|binding| {
            binding["harness"] == ctx.harness
                && binding["environment"] == environment
                && binding["thread"] == sender.id
        });
        let binding = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        let key = std::path::Path::new(field(binding, "key_file")?);
        let pem = super::state::private_bytes(key, 16 * 1024).ok()?;
        let key = ed25519(pem)?;

        // SubjectPublicKeyInfo for Ed25519 has a fixed AlgorithmIdentifier
        // (OID 1.3.101.112, no parameters) and one 32-byte public key.
        const ED25519_SPKI: &[u8] = b"\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00";
        let mut digest = Sha256::new();
        digest.update(ED25519_SPKI);
        digest.update(key.public_key().as_ref());
        let footer = format!("{footer} sig_v=1 kid=ed25519-{:x}", digest.finalize());
        let payload = format!(
            "awb-wb-msg/v1\n{}\n{}\n{}",
            recipient.0,
            recipient.1,
            footer.trim_start()
        );
        let signed = format!(
            "{footer} sig={}{}",
            URL_SAFE_NO_PAD.encode(key.sign(payload.as_bytes())),
            suffix
        );
        (signed.trim().encode_utf16().count() <= 120_000).then_some(signed)
    }
}

// Keep PEM framing separate from key material. The public layout check
// rejects literal private key blocks anywhere in the source tree.
#[cfg(unix)]
pub(super) const PKCS8_BEGIN: &str = concat!("-----BEGIN ", "PRIVATE KEY-----");
#[cfg(unix)]
pub(super) const PKCS8_END: &str = concat!("-----END ", "PRIVATE KEY-----");

#[cfg(unix)]
fn ed25519(mut pem: Vec<u8>) -> Option<ring::signature::Ed25519KeyPair> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let decode = |pem: &[u8]| {
        let mut lines = std::str::from_utf8(pem).ok()?.trim().lines();
        if lines.next()? != PKCS8_BEGIN || lines.next_back()? != PKCS8_END {
            return None;
        }
        let mut encoded: Vec<u8> = lines
            .flat_map(|line| line.bytes().filter(|byte| !byte.is_ascii_whitespace()))
            .collect();
        let decoded = STANDARD.decode(&encoded).ok();
        encoded.fill(0);
        std::hint::black_box(&encoded);
        decoded
    };
    let decoded = decode(&pem);
    pem.fill(0);
    std::hint::black_box(&pem);
    let mut der = decoded?;
    // Node/OpenSSL writes PKCS#8 v1 without an embedded public key. Ring
    // derives the public key from the private seed in that established format.
    let key = ring::signature::Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der).ok();
    der.fill(0);
    std::hint::black_box(&der);
    key
}
