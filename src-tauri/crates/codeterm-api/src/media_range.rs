use axum::{
    body::Body,
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};

pub(crate) const STREAM_CHUNK_BYTES: usize = 65536;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ByteRange {
    pub(crate) start: u64,
    pub(crate) end: u64,
    pub(crate) partial: bool,
}

pub(crate) fn byte_range(value: Option<&str>, size: u64) -> Result<ByteRange, ()> {
    let Some(value) = value else {
        return Ok(ByteRange {
            start: 0,
            end: size.checked_sub(1).ok_or(())?,
            partial: false,
        });
    };
    if value.len() > 128 {
        return Err(());
    }
    let value = value.strip_prefix("bytes=").ok_or(())?;
    let (start, end) = value.split_once('-').ok_or(())?;
    let number = |text: &str| {
        if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) {
            text.parse::<u64>().map_err(|_| ())
        } else {
            Err(())
        }
    };
    let (start, end) = if start.is_empty() {
        let suffix = number(end)?;
        if suffix == 0 {
            return Err(());
        }
        (size.saturating_sub(suffix), size.checked_sub(1).ok_or(())?)
    } else {
        let start = number(start)?;
        let end = if end.is_empty() {
            size.checked_sub(1).ok_or(())?
        } else {
            number(end)?.min(size.saturating_sub(1))
        };
        (start, end)
    };
    if start > end || start >= size {
        return Err(());
    }
    Ok(ByteRange {
        start,
        end,
        partial: true,
    })
}

pub(crate) trait MediaReader: Clone + Send + Sync + 'static {
    fn size(&self) -> u64;
    fn content_type(&self) -> String;
    fn read(&self, offset: u64, length: usize) -> std::io::Result<Vec<u8>>;
}

pub(crate) fn playback_response(
    source: impl MediaReader,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, &'static str)> {
    let unavailable = || (StatusCode::NOT_FOUND, "media unavailable");
    let size = source.size();
    let ranges = headers.get_all(header::RANGE).iter().collect::<Vec<_>>();
    let range = if ranges.len() > 1 {
        Err(())
    } else {
        ranges
            .first()
            .map(|value| value.to_str().map_err(|_| ()))
            .transpose()
            .and_then(|value| byte_range(value, size))
    };
    let Ok(range) = range else {
        let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes */{}", size)).map_err(|_| unavailable())?,
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        return Ok(response);
    };
    let content_type = source.content_type();
    let length = range.end - range.start + 1;
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        let mut offset = range.start;
        let end = range.end;
        Body::from_stream(async_stream::stream! {
            while offset <= end {
                let count = (end - offset + 1).min(STREAM_CHUNK_BYTES as u64) as usize;
                let reader = source.clone();
                let chunk = match tokio::task::spawn_blocking(move || reader.read(offset, count)).await {
                    Ok(value) => value,
                    Err(error) => Err(std::io::Error::other(error)),
                };
                match chunk {
                    Ok(chunk) if chunk.is_empty() => break,
                    Ok(chunk) => {
                        offset += chunk.len() as u64;
                        yield Ok::<_, std::io::Error>(axum::body::Bytes::from(chunk));
                    }
                    Err(error) => {
                        yield Err(error);
                        break;
                    }
                }
            }
        })
    };
    let mut response = Response::new(body);
    *response.status_mut() = if range.partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&content_type).map_err(|_| unavailable())?,
    );
    headers.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).map_err(|_| unavailable())?,
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("cross-origin"),
    );
    if range.partial {
        headers.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes {}-{}/{}", range.start, range.end, size))
                .map_err(|_| unavailable())?,
        );
    }
    Ok(response)
}
