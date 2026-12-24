//! Adding pictures to Apple Photos, with the "add only" permission: Brackit
//! can put pictures in, and can't see, change or delete anything there.

use crate::server::ForPhotos;
use block2::RcBlock;
use objc2::rc::autoreleasepool;
use objc2_foundation::{NSString, NSURL};
use objc2_photos::{PHAccessLevel, PHAssetCreationRequest, PHAssetResourceCreationOptions, PHAssetResourceType, PHAuthorizationStatus, PHPhotoLibrary};
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

const NO: &str = "Brackit isn't allowed to add to Photos. Turn it on in System Settings → Privacy & Security → Photos";

/// Ask (macOS shows its question the first time) and wait for the answer.
fn allowed() -> Result<(), String> {
    let level = PHAccessLevel::AddOnly;
    let mut status = unsafe { PHPhotoLibrary::authorizationStatusForAccessLevel(level) };
    if status == PHAuthorizationStatus::NotDetermined {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |s: PHAuthorizationStatus| {
            let _ = tx.send(s);
        });
        unsafe { PHPhotoLibrary::requestAuthorizationForAccessLevel_handler(level, &block) };
        status = rx.recv_timeout(Duration::from_secs(300)).map_err(|_| "Photos didn't answer".to_string())?;
    }
    if status == PHAuthorizationStatus::Authorized || status == PHAuthorizationStatus::Limited {
        Ok(())
    } else {
        Err(NO.into())
    }
}

/// Add one picture (its RAW, if any, as the same picture's original) and wait
/// until Photos has taken it. The files stay where they are.
pub fn add(p: &ForPhotos) -> Result<(), String> {
    allowed()?;
    for f in std::iter::once(&p.file).chain(p.raw.iter().map(|r| &r.0)) {
        if !f.is_file() {
            return Err("The file isn't there any more".into());
        }
    }
    autoreleasepool(|_| {
        let main = if p.video { PHAssetResourceType::Video } else { PHAssetResourceType::Photo };
        let mut parts = vec![(main, p.file.clone(), p.name.clone())];
        if let Some((file, name)) = &p.raw {
            parts.push((PHAssetResourceType::AlternatePhoto, file.clone(), name.clone()));
        }
        let change = RcBlock::new(move || {
            // (runs on Photos' own queue)
            let req = unsafe { PHAssetCreationRequest::creationRequestForAsset() };
            for (kind, file, name) in &parts {
                let opts = unsafe { PHAssetResourceCreationOptions::new() };
                unsafe {
                    opts.setOriginalFilename(Some(&NSString::from_str(name)));
                    opts.setShouldMoveFile(false);
                    req.addResourceWithType_fileURL_options(*kind, &url(file), Some(&opts));
                }
            }
        });
        unsafe { PHPhotoLibrary::sharedPhotoLibrary().performChangesAndWait_error(RcBlock::as_ptr(&change)) }
            .map_err(|e| format!("Photos refused it: {}", e.localizedDescription()))
    })
}

fn url(f: &Path) -> objc2::rc::Retained<NSURL> {
    NSURL::fileURLWithPath(&NSString::from_str(&f.to_string_lossy()))
}
