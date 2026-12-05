//! The little of the S3 API the recorder needs, signed with AWS Signature
//! Version 4: put, get and head of one object, path-style. Cloudflare R2 and
//! Garage both take it.

use std::time::{Duration, SystemTime};

use hmac::{Hmac, Mac};
use reqwest::{Method, StatusCode};
use sha2::{Digest, Sha256};

pub struct Store {
    client: reqwest::Client,
    /// Such as `https://<account>.r2.cloudflarestorage.com`, without a slash at the end.
    endpoint: String,
    host: String,
    bucket: String,
    region: String,
    key_id: String,
    secret: String,
}

impl Store {
    pub fn new(
        endpoint: &str,
        bucket: &str,
        region: &str,
        key_id: &str,
        secret: &str,
    ) -> Result<Self, String> {
        let endpoint = endpoint.trim_end_matches('/');
        let host = endpoint
            .strip_prefix("https://")
            .or_else(|| endpoint.strip_prefix("http://"))
            .filter(|host| !host.is_empty() && !host.contains('/'))
            .ok_or_else(|| format!("want an http(s)://host[:port] endpoint, got '{endpoint}'"))?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            client,
            endpoint: endpoint.to_owned(),
            host: host.to_owned(),
            bucket: bucket.to_owned(),
            region: region.to_owned(),
            key_id: key_id.to_owned(),
            secret: secret.to_owned(),
        })
    }

    pub async fn put(
        &self,
        key: &str,
        body: Vec<u8>,
        content_type: &str,
        meta: &[(&str, String)],
    ) -> Result<(), String> {
        let mut headers = vec![("content-type".to_owned(), content_type.to_owned())];
        for (name, value) in meta {
            headers.push((format!("x-amz-meta-{name}"), value.clone()));
        }
        self.send(Method::PUT, key, headers, body).await.map(|_| ())
    }

    /// The object, or None if there is none.
    pub async fn get(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self
            .send(Method::GET, key, Vec::new(), Vec::new())
            .await?
            .map(|(_, body)| body))
    }

    /// The object's `x-amz-meta-*` values, or None if there is none.
    pub async fn head(&self, key: &str) -> Result<Option<Vec<(String, String)>>, String> {
        Ok(self
            .send(Method::HEAD, key, Vec::new(), Vec::new())
            .await?
            .map(|(headers, _)| {
                headers
                    .iter()
                    .filter_map(|(name, value)| {
                        let name = name.as_str().strip_prefix("x-amz-meta-")?;
                        Some((name.to_owned(), value.to_str().ok()?.to_owned()))
                    })
                    .collect()
            }))
    }

    /// None when the object is not there.
    async fn send(
        &self,
        method: Method,
        key: &str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<Option<(reqwest::header::HeaderMap, Vec<u8>)>, String> {
        let path = format!("/{}/{}", self.bucket, key);
        let signed = sign(
            &Request {
                method: method.as_str(),
                host: &self.host,
                path: &path,
                headers,
                body: &body,
            },
            &self.region,
            &self.key_id,
            &self.secret,
            SystemTime::now(),
        );
        let mut request = self.client.request(
            method.clone(),
            format!("{}{}", self.endpoint, encode_path(&path)),
        );
        for (name, value) in signed {
            // reqwest sets Host itself, from the URL.
            if name != "host" {
                request = request.header(name, value);
            }
        }
        let response = request
            .body(body)
            .send()
            .await
            .map_err(|e| format!("{method} {key}: {e}"))?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let headers = response.headers().clone();
        let body = response
            .bytes()
            .await
            .map_err(|e| format!("{method} {key}: {e}"))?;
        if !status.is_success() {
            // S3 errors are XML with a code and a message, and carry no secrets.
            let text = String::from_utf8_lossy(&body);
            return Err(format!("{method} {key}: {status} {}", text.trim()));
        }
        Ok(Some((headers, body.to_vec())))
    }
}

struct Request<'a> {
    method: &'a str,
    host: &'a str,
    /// Not yet encoded.
    path: &'a str,
    headers: Vec<(String, String)>,
    body: &'a [u8],
}

/// Every header the request must carry, signature included, names in lower case.
fn sign(
    request: &Request,
    region: &str,
    key_id: &str,
    secret: &str,
    now: SystemTime,
) -> Vec<(String, String)> {
    // 2026-12-05T15:36:58Z becomes 20261205T153658Z.
    let stamp: String = humantime::format_rfc3339_seconds(now)
        .to_string()
        .chars()
        .filter(|c| !matches!(c, '-' | ':'))
        .collect();
    let date = &stamp[..8];
    let payload = hex(&Sha256::digest(request.body));
    let mut headers = request.headers.clone();
    headers.extend([
        ("host".to_owned(), request.host.to_owned()),
        ("x-amz-content-sha256".to_owned(), payload.clone()),
        ("x-amz-date".to_owned(), stamp.clone()),
    ]);
    headers.sort();
    let names = headers
        .iter()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>()
        .join(";");
    let canonical_headers: String = headers
        .iter()
        .map(|(name, value)| format!("{name}:{}\n", value.trim()))
        .collect();
    let canonical = format!(
        "{}\n{}\n\n{canonical_headers}\n{names}\n{payload}",
        request.method,
        encode_path(request.path),
    );
    let scope = format!("{date}/{region}/s3/aws4_request");
    let to_sign = format!(
        "AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{}",
        hex(&Sha256::digest(canonical.as_bytes()))
    );
    let signature = hex(&hmac(&signing_key(secret, date, region, "s3"), &to_sign));
    headers.push((
        "authorization".to_owned(),
        format!(
            "AWS4-HMAC-SHA256 Credential={key_id}/{scope}, SignedHeaders={names}, Signature={signature}"
        ),
    ));
    headers
}

fn signing_key(secret: &str, date: &str, region: &str, service: &str) -> Vec<u8> {
    [date, region, service, "aws4_request"]
        .into_iter()
        .fold(format!("AWS4{secret}").into_bytes(), |key, part| {
            hmac(&key, part)
        })
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// URI-encodes everything but unreserved characters and the slashes.
fn encode_path(path: &str) -> String {
    path.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // From AWS's "Deriving a signing key" example.
    #[test]
    fn derives_the_signing_key() {
        let key = signing_key(
            "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            "20120215",
            "us-east-1",
            "iam",
        );
        assert_eq!(
            hex(&key),
            "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d"
        );
    }

    // The "GET Object" example of AWS's S3 signature documentation.
    #[test]
    fn signs_a_request() {
        let headers = sign(
            &Request {
                method: "GET",
                host: "examplebucket.s3.amazonaws.com",
                path: "/test.txt",
                headers: vec![("range".to_owned(), "bytes=0-9".to_owned())],
                body: b"",
            },
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            humantime::parse_rfc3339("2013-05-24T00:00:00Z").unwrap(),
        );
        let auth = &headers
            .iter()
            .find(|(n, _)| n == "authorization")
            .unwrap()
            .1;
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, \
             SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, \
             Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn encodes_keys() {
        assert_eq!(encode_path("/b/a b/c+d.m4s"), "/b/a%20b/c%2Bd.m4s");
    }

    #[test]
    fn refuses_an_endpoint_with_a_path() {
        assert!(Store::new("https://x.example/bucket", "b", "auto", "k", "s").is_err());
        assert!(Store::new("ftp://x.example", "b", "auto", "k", "s").is_err());
        assert!(Store::new("http://127.0.0.1:4850/", "b", "auto", "k", "s").is_ok());
    }
}
