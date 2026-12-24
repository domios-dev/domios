//! Windows recording: GDI frames encoded to H.264 MP4 by Media Foundation on a dedicated thread.
//! One reused frame buffer plus the sink writer's throttled queue keep memory bounded.

use std::ffi::c_void;
use std::mem::{size_of, transmute};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use windows::core::{s, w, Interface, HRESULT, HSTRING, PCWSTR};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
    ReleaseDC, SelectObject, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Media::MediaFoundation::{
    IMFMediaBuffer, IMFMediaType, IMFSample, IMFSinkWriter, MFMediaType_Video, MFVideoFormat_H264,
    MFVideoFormat_RGB32, MFVideoInterlace_Progressive, MFSTARTUP_FULL, MF_MT_AVG_BITRATE,
    MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE,
    MF_MT_MAJOR_TYPE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE, MF_VERSION,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DrawIconEx, GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, DI_NORMAL, HICON, ICONINFO,
};

use super::lifecycle::Recorder;
use super::plan::{Rect, BITRATE, FRAME_RATE, MAX_SECONDS};
use super::{CaptureArea, Done};

pub(super) const EXTENSION: &str = "mp4";
const NO_MEDIA_FOUNDATION: &str =
    "Screen recording needs Windows Media Foundation (Media Feature Pack).";

type CreateObject = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;

/// Resolved at run time: Windows N editions lack these DLLs and must still start the app.
struct MediaFoundation {
    startup: unsafe extern "system" fn(u32, u32) -> HRESULT,
    shutdown: unsafe extern "system" fn() -> HRESULT,
    create_media_type: CreateObject,
    create_sample: CreateObject,
    create_buffer: unsafe extern "system" fn(u32, *mut *mut c_void) -> HRESULT,
    create_sink_writer:
        unsafe extern "system" fn(PCWSTR, *mut c_void, *mut c_void, *mut *mut c_void) -> HRESULT,
}

// The target types are the struct fields; spelling each signature twice would let them drift.
#[allow(clippy::missing_transmute_annotations)]
fn load_media_foundation() -> Option<MediaFoundation> {
    // SAFETY: each symbol is transmuted to its documented mfplat/mfreadwrite signature.
    unsafe {
        let platform = LoadLibraryExW(w!("mfplat.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        let readwrite =
            LoadLibraryExW(w!("mfreadwrite.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        Some(MediaFoundation {
            startup: transmute(GetProcAddress(platform, s!("MFStartup"))?),
            shutdown: transmute(GetProcAddress(platform, s!("MFShutdown"))?),
            create_media_type: transmute(GetProcAddress(platform, s!("MFCreateMediaType"))?),
            create_sample: transmute(GetProcAddress(platform, s!("MFCreateSample"))?),
            create_buffer: transmute(GetProcAddress(platform, s!("MFCreateMemoryBuffer"))?),
            create_sink_writer: transmute(GetProcAddress(
                readwrite,
                s!("MFCreateSinkWriterFromURL"),
            )?),
        })
    }
}

fn media_foundation() -> Option<&'static MediaFoundation> {
    static LOADED: OnceLock<Option<MediaFoundation>> = OnceLock::new();
    LOADED.get_or_init(load_media_foundation).as_ref()
}

pub(super) fn unavailable_reason() -> Option<String> {
    media_foundation()
        .is_none()
        .then(|| NO_MEDIA_FOUNDATION.into())
}

fn text(err: windows::core::Error) -> String {
    format!("Screen recording failed: {err}")
}

impl MediaFoundation {
    unsafe fn object<T: Interface>(&self, create: CreateObject) -> Result<T, String> {
        let mut raw = std::ptr::null_mut();
        create(&mut raw).ok().map_err(text)?;
        Ok(T::from_raw(raw))
    }

    unsafe fn video_type(&self, width: u32, height: u32) -> Result<IMFMediaType, String> {
        let kind: IMFMediaType = self.object(self.create_media_type)?;
        let pair = |high: u32, low: u32| (u64::from(high) << 32) | u64::from(low);
        kind.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
            .map_err(text)?;
        kind.SetUINT64(&MF_MT_FRAME_SIZE, pair(width, height))
            .map_err(text)?;
        kind.SetUINT64(&MF_MT_FRAME_RATE, pair(FRAME_RATE, 1))
            .map_err(text)?;
        kind.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pair(1, 1))
            .map_err(text)?;
        kind.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
            .map_err(text)?;
        Ok(kind)
    }

    unsafe fn sink(
        &self,
        path: &Path,
        width: u32,
        height: u32,
    ) -> Result<(IMFSinkWriter, u32), String> {
        let url = HSTRING::from(path.to_string_lossy().as_ref());
        let mut raw = std::ptr::null_mut();
        (self.create_sink_writer)(
            PCWSTR(url.as_ptr()),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut raw,
        )
        .ok()
        .map_err(text)?;
        let writer = IMFSinkWriter::from_raw(raw);

        let target = self.video_type(width, height)?;
        target
            .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
            .map_err(text)?;
        target
            .SetUINT32(&MF_MT_AVG_BITRATE, BITRATE)
            .map_err(text)?;
        let stream = writer.AddStream(&target).map_err(text)?;

        let input = self.video_type(width, height)?;
        input
            .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)
            .map_err(text)?;
        // A positive stride declares the rows top-down, matching the capture bitmap.
        input
            .SetUINT32(&MF_MT_DEFAULT_STRIDE, width * 4)
            .map_err(text)?;
        writer
            .SetInputMediaType(stream, &input, None)
            .map_err(text)?;
        writer.BeginWriting().map_err(text)?;
        Ok((writer, stream))
    }

    unsafe fn sample(&self, pixels: &[u8], time: i64, duration: i64) -> Result<IMFSample, String> {
        let length = pixels.len() as u32;
        let mut raw = std::ptr::null_mut();
        (self.create_buffer)(length, &mut raw).ok().map_err(text)?;
        let buffer = IMFMediaBuffer::from_raw(raw);
        let mut target = std::ptr::null_mut();
        buffer.Lock(&mut target, None, None).map_err(text)?;
        std::ptr::copy_nonoverlapping(pixels.as_ptr(), target, pixels.len());
        buffer.Unlock().map_err(text)?;
        buffer.SetCurrentLength(length).map_err(text)?;
        let sample: IMFSample = self.object(self.create_sample)?;
        sample.AddBuffer(&buffer).map_err(text)?;
        sample.SetSampleTime(time).map_err(text)?;
        sample.SetSampleDuration(duration).map_err(text)?;
        Ok(sample)
    }
}

/// The screen region copied (and scaled) into one top-down BGRA bitmap that every frame reuses.
struct Frame {
    screen: HDC,
    memory: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut u8,
    source: Rect,
    width: i32,
    height: i32,
}

impl Frame {
    unsafe fn new(source: Rect, (width, height): (u32, u32)) -> Result<Self, String> {
        let (width, height) = (width as i32, height as i32);
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("Screen recording could not reach the desktop.".into());
        }
        let memory = CreateCompatibleDC(Some(screen));
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(Some(screen), &info, DIB_RGB_COLORS, &mut bits, None, 0);
        let bitmap = match bitmap {
            Ok(bitmap) if !memory.is_invalid() && !bits.is_null() => bitmap,
            _ => {
                let _ = DeleteDC(memory);
                ReleaseDC(None, screen);
                return Err("Screen recording could not allocate a frame.".into());
            }
        };
        let previous = SelectObject(memory, HGDIOBJ(bitmap.0));
        SetStretchBltMode(memory, HALFTONE);
        Ok(Self {
            screen,
            memory,
            bitmap,
            previous,
            bits: bits.cast(),
            source,
            width,
            height,
        })
    }

    /// Copies the current screen and cursor. A locked or switching desktop keeps the last frame.
    unsafe fn capture(&mut self) -> &[u8] {
        let (source_width, source_height) = (self.source.width as i32, self.source.height as i32);
        if source_width == self.width && source_height == self.height {
            let _ = BitBlt(
                self.memory,
                0,
                0,
                self.width,
                self.height,
                Some(self.screen),
                self.source.x,
                self.source.y,
                SRCCOPY,
            );
        } else {
            let _ = StretchBlt(
                self.memory,
                0,
                0,
                self.width,
                self.height,
                Some(self.screen),
                self.source.x,
                self.source.y,
                source_width,
                source_height,
                SRCCOPY,
            );
        }
        self.draw_cursor();
        let _ = GdiFlush();
        std::slice::from_raw_parts(self.bits, (self.width * self.height * 4) as usize)
    }

    unsafe fn draw_cursor(&self) {
        let mut cursor = CURSORINFO {
            cbSize: size_of::<CURSORINFO>() as u32,
            ..Default::default()
        };
        if GetCursorInfo(&mut cursor).is_err() || cursor.flags != CURSOR_SHOWING {
            return;
        }
        let icon = HICON(cursor.hCursor.0);
        let mut info = ICONINFO::default();
        if GetIconInfo(icon, &mut info).is_err() {
            return;
        }
        let along = |position: i32, start: i32, output: i32, input: u32| {
            (i64::from(position - start) * i64::from(output) / i64::from(input.max(1))) as i32
        };
        let x = along(
            cursor.ptScreenPos.x,
            self.source.x,
            self.width,
            self.source.width,
        );
        let y = along(
            cursor.ptScreenPos.y,
            self.source.y,
            self.height,
            self.source.height,
        );
        let _ = DrawIconEx(
            self.memory,
            x - info.xHotspot as i32,
            y - info.yHotspot as i32,
            icon,
            0,
            0,
            0,
            None,
            DI_NORMAL,
        );
        let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
        let _ = DeleteObject(HGDIOBJ(info.hbmColor.0));
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        // SAFETY: the handles were created together in `new` and are released once.
        unsafe {
            SelectObject(self.memory, self.previous);
            let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            let _ = DeleteDC(self.memory);
            ReleaseDC(None, self.screen);
        }
    }
}

/// COM and Media Foundation for the recorder thread.
struct Platform(&'static MediaFoundation);

impl Platform {
    unsafe fn enter() -> Result<Self, String> {
        let api = media_foundation().ok_or_else(|| NO_MEDIA_FOUNDATION.to_string())?;
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(text)?;
        if let Err(err) = (api.startup)(MF_VERSION, MFSTARTUP_FULL).ok() {
            CoUninitialize();
            return Err(text(err));
        }
        Ok(Self(api))
    }
}

impl Drop for Platform {
    fn drop(&mut self) {
        // SAFETY: pairs the successful startup calls made in `enter` on this thread.
        unsafe {
            let _ = (self.0.shutdown)();
            CoUninitialize();
        }
    }
}

// Field order is release order: the writer and bitmap go before the platform shuts down.
struct Encoder {
    writer: IMFSinkWriter,
    stream: u32,
    frame: Frame,
    platform: Platform,
}

impl Encoder {
    unsafe fn open(source: Rect, output: (u32, u32), path: &Path) -> Result<Self, String> {
        let platform = Platform::enter()?;
        let (writer, stream) = platform.0.sink(path, output.0, output.1)?;
        let frame = Frame::new(source, output)?;
        Ok(Self {
            writer,
            stream,
            frame,
            platform,
        })
    }

    /// Writes frames on a fixed clock until asked to stop; timestamps follow real elapsed time.
    unsafe fn run(&mut self, stop: &Receiver<()>) -> Result<(), String> {
        let interval = Duration::from_secs(1) / FRAME_RATE;
        let limit = Duration::from_secs(u64::from(MAX_SECONDS));
        let ticks = |duration: Duration| (duration.as_nanos() / 100) as i64;
        let started = Instant::now();
        let mut due = started;
        loop {
            let elapsed = started.elapsed();
            let sample =
                self.platform
                    .0
                    .sample(self.frame.capture(), ticks(elapsed), ticks(interval))?;
            self.writer
                .WriteSample(self.stream, &sample)
                .map_err(text)?;
            // A slow frame drops the ones it overran instead of queueing them.
            due = (due + interval).max(Instant::now());
            match stop.recv_timeout(due.saturating_duration_since(Instant::now())) {
                Err(RecvTimeoutError::Timeout) if elapsed < limit => {}
                _ => break,
            }
        }
        self.writer.Finalize().map_err(text)
    }
}

/// The recorder thread; dropping the sender also ends it.
struct RecorderThread(mpsc::Sender<()>);

impl Recorder for RecorderThread {
    fn stop(&mut self) {
        let _ = self.0.send(());
    }

    // A thread cannot be killed; it ends with the process, leaving only a `.partial` file.
    fn kill(&mut self) {
        self.stop();
    }
}

pub(super) fn start(
    area: &CaptureArea,
    path: &Path,
    done: Done,
) -> Result<Box<dyn Recorder>, String> {
    let (source, output) = (area.screen, area.output);
    let path: PathBuf = path.to_path_buf();
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
    std::thread::Builder::new()
        .name("domios-screen-recorder".into())
        .spawn(move || {
            // SAFETY: every Win32 and COM object lives and dies on this thread.
            let result = unsafe {
                match Encoder::open(source, output, &path) {
                    Ok(mut encoder) => {
                        let _ = ready_tx.send(Ok(()));
                        encoder.run(&stop_rx)
                    }
                    Err(err) => {
                        let _ = ready_tx.send(Err(err));
                        return;
                    }
                }
            };
            done(result.map(|()| path));
        })
        .map_err(|err| format!("Could not start the recorder: {err}"))?;
    ready_rx
        .recv()
        .map_err(|_| "The recorder stopped unexpectedly.".to_string())??;
    Ok(Box::new(RecorderThread(stop_tx)))
}
