//! Linux aarch64 inline-hook backend for the QQNT packet binding.
//!
//! Each hooked function is replaced at its entry by a 16-byte absolute branch
//! (`ldr x17, .; br x17` + literal), and a trampoline page replays the first
//! four instructions before jumping back to `entry + 16`.

#![cfg(all(target_os = "linux", target_arch = "aarch64"))]

use super::HookError;
use crate::elf::PacketBindingProbe;
use napi::sys::{
    napi_close_handle_scope, napi_create_buffer_copy, napi_create_int32, napi_create_object,
    napi_create_string_utf8, napi_deferred, napi_env, napi_get_buffer_info, napi_handle_scope,
    napi_is_buffer, napi_open_handle_scope, napi_resolve_deferred, napi_set_named_property,
    napi_value,
};
use std::collections::VecDeque;
use std::ffi::c_void;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

type Converter = unsafe extern "C" fn(napi_env, napi_value) -> QqString;
type Resolver = unsafe extern "C" fn(*mut u8);
type ReceiveHandler = unsafe extern "C" fn(*mut u8, *mut u8, *mut u8) -> i64;

#[repr(C)]
pub struct QqString {
    data: [u8; 24],
}

const PAGE_SIZE: usize = 0x1000;
const PATCH_LEN: usize = 16;
const TRAMPOLINE_STUB: usize = 32;

static INSTALL_LOCK: Mutex<()> = Mutex::new(());
static ORIGINAL_CONVERTER: AtomicUsize = AtomicUsize::new(0);
static CONVERTER_TARGET: AtomicUsize = AtomicUsize::new(0);
static RESOLVER_TARGET: AtomicUsize = AtomicUsize::new(0);
static RECEIVE_TARGET: AtomicUsize = AtomicUsize::new(0);
static ORIGINAL_RECEIVE: AtomicUsize = AtomicUsize::new(0);
static RECEIVE_PAGE: AtomicUsize = AtomicUsize::new(0);
static RECEIVE_QUEUE: Mutex<VecDeque<super::ReceivePacket>> = Mutex::new(VecDeque::new());
static RECEIVE_QUEUE_BYTES: AtomicUsize = AtomicUsize::new(0);
const MAX_RECEIVE_PAYLOAD: usize = 1024 * 1024;
const MAX_RECEIVE_QUEUE_BYTES: usize = 8 * 1024 * 1024;
const MAX_RECEIVE_STRING: usize = 4096;

pub fn drain_receive_packets() -> Vec<super::ReceivePacket> {
    let mut queue = RECEIVE_QUEUE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let packets: Vec<_> = queue.drain(..).collect();
    RECEIVE_QUEUE_BYTES.store(0, Ordering::Release);
    packets
}

fn errno() -> i32 {
    unsafe { *libc::__errno_location() }
}

fn prot_of(addr: usize) -> Option<libc::c_int> {
    let maps = std::fs::read_to_string("/proc/self/maps").ok()?;
    for line in maps.lines() {
        let Some((range, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let Some((start_s, end_s)) = range.split_once('-') else {
            continue;
        };
        let (Ok(start), Ok(end)) = (
            usize::from_str_radix(start_s, 16),
            usize::from_str_radix(end_s, 16),
        ) else {
            continue;
        };
        if addr < start || addr >= end {
            continue;
        }
        let perms = rest.split_whitespace().next().unwrap_or("r-xp");
        let mut prot = 0;
        if perms.contains('r') {
            prot |= libc::PROT_READ;
        }
        if perms.contains('w') {
            prot |= libc::PROT_WRITE;
        }
        if perms.contains('x') {
            prot |= libc::PROT_EXEC;
        }
        return Some(prot);
    }
    None
}

fn mprotect_set(addr: usize, prot: libc::c_int) -> Result<(), HookError> {
    if unsafe { libc::mprotect(addr as *mut c_void, PAGE_SIZE, prot) } != 0 {
        Err(HookError::Create(format!(
            "mprotect failed errno={}",
            errno()
        )))
    } else {
        Ok(())
    }
}

fn ldr_literal(rd: u32, imm19: i32) -> u32 {
    0x5800_0000 | (((imm19 as u32) & 0x7ffff) << 5) | (rd & 31)
}

fn br(reg: u32) -> u32 {
    0xD61F_0000 | ((reg & 31) << 5)
}

fn aarch64_pc_relative(word: u32) -> bool {
    if word & 0x7C00_0000 == 0x1400_0000 {
        return true;
    }
    if word & 0xFF00_0000 == 0x5400_0000 {
        return true;
    }
    if word & 0x7F00_0000 == 0x3400_0000 || word & 0x7F00_0000 == 0x3600_0000 {
        return true;
    }
    if word & 0x9F00_0000 == 0x1000_0000 || word & 0x9F00_0000 == 0x9000_0000 {
        return true;
    }
    matches!(
        word & 0xFF00_0000,
        0x1800_0000 | 0x5800_0000 | 0x9800_0000 | 0xD800_0000
    )
}

fn verify_prologue(target: usize) -> Result<(), HookError> {
    let bytes = unsafe { std::ptr::read_unaligned(target as *const [u8; PATCH_LEN]) };
    for word in bytes.chunks_exact(4) {
        let instruction = u32::from_ne_bytes(word.try_into().unwrap());
        if aarch64_pc_relative(instruction) {
            return Err(HookError::Create(format!(
                "target prologue is PC-relative: {instruction:#010x}"
            )));
        }
    }
    Ok(())
}

unsafe fn flush_icache(start: usize, length: usize) {
    const LINE: usize = 64;
    let mut address = start & !(LINE - 1);
    let end = start + length;
    while address < end {
        unsafe {
            core::arch::asm!("dc cvau, {addr}", addr = in(reg) address);
        }
        address += LINE;
    }
    unsafe {
        core::arch::asm!("dsb ish");
    }
    let mut address = start & !(LINE - 1);
    while address < end {
        unsafe {
            core::arch::asm!("ic ivau, {addr}", addr = in(reg) address);
        }
        address += LINE;
    }
    unsafe {
        core::arch::asm!("dsb ish", "isb");
    }
}

fn alloc_page(size: usize) -> Result<usize, HookError> {
    let pointer = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            size,
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
            -1,
            0,
        )
    };
    if pointer == libc::MAP_FAILED {
        Err(HookError::Create(format!(
            "mmap trampoline page failed errno={}",
            errno()
        )))
    } else {
        Ok(pointer as usize)
    }
}

/// Install an absolute branch at `target` to `shim` and return the trampoline
/// address that executes the original prologue and resumes at `target + 16`.
unsafe fn install_hook(target: usize, shim: usize) -> Result<usize, HookError> {
    let page = alloc_page(PAGE_SIZE)?;
    let base = page as *mut u8;
    unsafe {
        std::ptr::copy_nonoverlapping(target as *const u8, base, PATCH_LEN);
        let tail = base.add(PATCH_LEN) as *mut u32;
        tail.write_unaligned(ldr_literal(16, 2));
        tail.add(1).write_unaligned(br(16));
        base.add(PATCH_LEN + 8)
            .cast::<u64>()
            .write_unaligned((target + PATCH_LEN) as u64);
        let stub = base.add(TRAMPOLINE_STUB) as *mut u32;
        stub.write_unaligned(ldr_literal(17, 2));
        stub.add(1).write_unaligned(br(17));
        base.add(TRAMPOLINE_STUB + 8)
            .cast::<u64>()
            .write_unaligned(shim as u64);
        flush_icache(page, PAGE_SIZE);
    }
    mprotect_set(page, libc::PROT_READ | libc::PROT_EXEC).inspect_err(|_| unsafe {
        libc::munmap(page as *mut c_void, PAGE_SIZE);
    })?;

    let page_start = target & !(PAGE_SIZE - 1);
    let original = prot_of(target).unwrap_or(libc::PROT_READ | libc::PROT_EXEC);
    mprotect_set(page_start, libc::PROT_READ | libc::PROT_WRITE).inspect_err(|_| unsafe {
        libc::munmap(page as *mut c_void, PAGE_SIZE);
    })?;
    unsafe {
        let site = target as *mut u8;
        site.cast::<u32>().write_unaligned(ldr_literal(17, 2));
        site.add(4).cast::<u32>().write_unaligned(br(17));
        site.add(8).cast::<u64>().write_unaligned(shim as u64);
        flush_icache(target, PATCH_LEN);
    }
    let _ = mprotect_set(page_start, original);
    Ok(page)
}

fn already_installed(converter: usize, resolver: usize) -> bool {
    CONVERTER_TARGET.load(Ordering::Acquire) == converter
        && RESOLVER_TARGET.load(Ordering::Acquire) == resolver
}

pub fn install(probe: &PacketBindingProbe) -> Result<(), HookError> {
    let base = probe.module_base;
    let converter = base
        .checked_add(probe.converter_rva as usize)
        .ok_or_else(|| HookError::Create("converter address overflow".into()))?;
    let resolver = base
        .checked_add(probe.resolve_action_rva as usize)
        .ok_or_else(|| HookError::Create("resolver address overflow".into()))?;

    if already_installed(converter, resolver) {
        return Ok(());
    }
    if CONVERTER_TARGET.load(Ordering::Acquire) != 0
        || RESOLVER_TARGET.load(Ordering::Acquire) != 0
    {
        return Err(HookError::DifferentTarget);
    }

    let _guard = INSTALL_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if already_installed(converter, resolver) {
        return Ok(());
    }
    if CONVERTER_TARGET.load(Ordering::Acquire) != 0
        || RESOLVER_TARGET.load(Ordering::Acquire) != 0
    {
        return Err(HookError::DifferentTarget);
    }

    verify_prologue(converter)?;
    verify_prologue(resolver)?;

    let converter_trampoline =
        unsafe { install_hook(converter, shim_converter as *const () as usize) }?;
    ORIGINAL_CONVERTER.store(converter_trampoline, Ordering::Release);
    if let Err(error) = unsafe { install_hook(resolver, shim_resolver as *const () as usize) } {
        ORIGINAL_CONVERTER.store(0, Ordering::Release);
        return Err(error);
    }
    CONVERTER_TARGET.store(converter, Ordering::Release);
    RESOLVER_TARGET.store(resolver, Ordering::Release);
    Ok(())
}

pub fn install_receive(probe: &PacketBindingProbe) -> Result<u64, HookError> {
    let receive_rva = probe.receive_rva as usize;
    if receive_rva == 0 {
        return Err(HookError::Create(
            "MSF receive handler xref was not found".into(),
        ));
    }
    let target = probe
        .module_base
        .checked_add(receive_rva)
        .ok_or_else(|| HookError::Create("receive address overflow".into()))?;
    if RECEIVE_TARGET.load(Ordering::Acquire) == target {
        return Ok(probe.receive_rva);
    }
    if RECEIVE_TARGET.load(Ordering::Acquire) != 0 {
        return Err(HookError::DifferentTarget);
    }
    let _guard = INSTALL_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if RECEIVE_TARGET.load(Ordering::Acquire) == target {
        return Ok(probe.receive_rva);
    }
    if RECEIVE_TARGET.load(Ordering::Acquire) != 0 {
        return Err(HookError::DifferentTarget);
    }
    verify_prologue(target)?;
    let trampoline = unsafe { install_hook(target, shim_receive as *const () as usize) }?;
    ORIGINAL_RECEIVE.store(trampoline, Ordering::Release);
    RECEIVE_PAGE.store(trampoline, Ordering::Release);
    RECEIVE_TARGET.store(target, Ordering::Release);
    Ok(probe.receive_rva)
}

unsafe extern "C" fn shim_converter(env: napi_env, value: napi_value) -> QqString {
    let trampoline = ORIGINAL_CONVERTER.load(Ordering::Acquire);
    if trampoline == 0 {
        return QqString { data: [0; 24] };
    }
    let original: Converter = unsafe { std::mem::transmute(trampoline) };

    let mut is_buffer = false;
    if unsafe { napi_is_buffer(env, value, &mut is_buffer) } != 0 || !is_buffer {
        return unsafe { original(env, value) };
    }

    let mut data: *mut c_void = std::ptr::null_mut();
    let mut length = 0usize;
    if unsafe { napi_get_buffer_info(env, value, &mut data, &mut length) } != 0
        || length > (isize::MAX as usize)
    {
        return unsafe { original(env, value) };
    }

    let placeholder = vec![b'A'; length];
    let mut placeholder_value: napi_value = std::ptr::null_mut();
    if unsafe {
        napi_create_string_utf8(
            env,
            placeholder.as_ptr().cast(),
            length as isize,
            &mut placeholder_value,
        )
    } != 0
        || placeholder_value.is_null()
    {
        return unsafe { original(env, value) };
    }

    let mut result = unsafe { original(env, placeholder_value) };
    if length != 0
        && let Some(output) = unsafe { qq_string_payload(result.data.as_mut_ptr(), length) }
    {
        unsafe { std::ptr::copy_nonoverlapping(data.cast::<u8>(), output, length) };
    }
    result
}

unsafe extern "C" fn shim_resolver(task: *mut u8) {
    if task.is_null() {
        return;
    }
    let state = unsafe { task.add(0x10).cast::<*mut u8>().read_unaligned() };
    if state.is_null() {
        return;
    }
    let env = unsafe { state.add(0x18).cast::<napi_env>().read_unaligned() };
    let deferred = unsafe { state.add(0x20).cast::<napi_deferred>().read_unaligned() };
    if env.is_null() || deferred.is_null() {
        return;
    }

    let result_code = unsafe { task.add(0x18).cast::<i32>().read_unaligned() };
    let Some((error_data, error_length)) = (unsafe { qq_string_bytes(task.add(0x20)) }) else {
        return;
    };
    let Some((response_data, response_length)) = (unsafe { qq_string_bytes(task.add(0x38)) }) else {
        return;
    };
    const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
    const MAX_ERROR_BYTES: usize = 1024 * 1024;
    if response_length > MAX_RESPONSE_BYTES || error_length > MAX_ERROR_BYTES {
        return;
    }

    let mut scope: napi_handle_scope = std::ptr::null_mut();
    if unsafe { napi_open_handle_scope(env, &mut scope) } != 0 || scope.is_null() {
        return;
    }
    let converted = unsafe {
        convert_response(
            env,
            deferred,
            result_code,
            error_data,
            error_length,
            response_data,
            response_length,
        )
    };
    let _ = unsafe { napi_close_handle_scope(env, scope) };
    if converted {
        unsafe {
            state
                .add(0x20)
                .cast::<napi_deferred>()
                .write_unaligned(std::ptr::null_mut())
        };
    }
}

#[allow(clippy::too_many_arguments)]
unsafe fn convert_response(
    env: napi_env,
    deferred: napi_deferred,
    result_code: i32,
    error_data: *const u8,
    error_length: usize,
    response_data: *const u8,
    response_length: usize,
) -> bool {
    let mut object: napi_value = std::ptr::null_mut();
    let mut result_value: napi_value = std::ptr::null_mut();
    let mut error_value: napi_value = std::ptr::null_mut();
    let mut response_value: napi_value = std::ptr::null_mut();
    if unsafe { napi_create_object(env, &mut object) } != 0
        || unsafe { napi_create_int32(env, result_code, &mut result_value) } != 0
        || unsafe { napi_set_named_property(env, object, c"result".as_ptr(), result_value) } != 0
        || unsafe {
            napi_create_string_utf8(
                env,
                error_data.cast(),
                error_length as isize,
                &mut error_value,
            )
        } != 0
        || unsafe { napi_set_named_property(env, object, c"errMsg".as_ptr(), error_value) } != 0
        || unsafe {
            napi_create_buffer_copy(
                env,
                response_length,
                response_data.cast(),
                std::ptr::null_mut(),
                &mut response_value,
            )
        } != 0
        || unsafe {
            napi_set_named_property(env, object, c"rspbuffer".as_ptr(), response_value)
        } != 0
        || unsafe { napi_resolve_deferred(env, deferred, object) } != 0
    {
        return false;
    }
    true
}

unsafe extern "C" fn shim_receive(arg1: *mut u8, rec: *mut u8, arg3: *mut u8) -> i64 {
    if let Some(packet) = unsafe { parse_receive_packet(rec) } {
        let mut queue = RECEIVE_QUEUE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let packet_size = packet.payload.len();
        while (!queue.is_empty()
            && RECEIVE_QUEUE_BYTES
                .load(Ordering::Acquire)
                .saturating_add(packet_size)
                > MAX_RECEIVE_QUEUE_BYTES)
            || queue.len() >= 2048
        {
            if let Some(old) = queue.pop_front() {
                RECEIVE_QUEUE_BYTES.fetch_sub(old.payload.len(), Ordering::AcqRel);
            }
        }
        RECEIVE_QUEUE_BYTES.fetch_add(packet_size, Ordering::AcqRel);
        queue.push_back(packet);
    }
    let trampoline = ORIGINAL_RECEIVE.load(Ordering::Acquire);
    if trampoline == 0 {
        return 0;
    }
    let original: ReceiveHandler = unsafe { std::mem::transmute(trampoline) };
    unsafe { original(arg1, rec, arg3) }
}

unsafe fn parse_receive_packet(rec: *mut u8) -> Option<super::ReceivePacket> {
    if rec.is_null() {
        return None;
    }
    let mut record = [0u8; 64];
    if !read_process_memory(rec.cast_const(), &mut record) {
        return None;
    }
    let inner = usize::from_ne_bytes(record[0..8].try_into().ok()?) as *const u8;
    if !inner.is_null() {
        let mut inner_record = [0u8; 0x48];
        if read_process_memory(inner, &mut inner_record) {
            if let Some(command) = read_qq_string_bytes(&inner_record, 0x20) {
                let buffer = usize::from_ne_bytes(inner_record[0x38..0x40].try_into().ok()?)
                    as *const u8;
                if let Some(payload) = read_receive_payload(buffer) {
                    return Some(super::ReceivePacket {
                        uin: String::new(),
                        command: String::from_utf8_lossy(&command).into_owned(),
                        sequence: 0,
                        payload,
                    });
                }
            }
        }
    }

    let uin = read_qq_string_bytes(&record, 0)?;
    let command = read_qq_string_bytes(&record, 32)?;
    let sequence = u32::from_ne_bytes(record[24..28].try_into().ok()?) as u64;
    let buffer = usize::from_ne_bytes(record[56..64].try_into().ok()?) as *const u8;
    let payload = read_receive_payload(buffer)?;
    Some(super::ReceivePacket {
        uin: String::from_utf8_lossy(&uin).into_owned(),
        command: String::from_utf8_lossy(&command).into_owned(),
        sequence,
        payload,
    })
}

fn read_receive_payload(buffer: *const u8) -> Option<Vec<u8>> {
    if buffer.is_null() {
        return None;
    }
    let mut buffer_range = [0u8; 16];
    if !read_process_memory(buffer, &mut buffer_range) {
        return None;
    }
    let start = usize::from_ne_bytes(buffer_range[0..8].try_into().ok()?) as *const u8;
    let end = usize::from_ne_bytes(buffer_range[8..16].try_into().ok()?) as *const u8;
    if start.is_null() || end.is_null() || end < start {
        return None;
    }
    let length = (end as usize).checked_sub(start as usize)?;
    if length == 0 || length > MAX_RECEIVE_PAYLOAD {
        return None;
    }
    let mut payload = vec![0u8; length];
    read_process_memory(start, &mut payload).then_some(payload)
}

fn read_process_memory(address: *const u8, destination: &mut [u8]) -> bool {
    if address.is_null() {
        return false;
    }
    if destination.is_empty() {
        return true;
    }
    let local = libc::iovec {
        iov_base: destination.as_mut_ptr().cast(),
        iov_len: destination.len(),
    };
    let remote = libc::iovec {
        iov_base: address.cast_mut().cast(),
        iov_len: destination.len(),
    };
    let copied = unsafe { libc::process_vm_readv(libc::getpid(), &local, 1, &remote, 1, 0) };
    copied == destination.len() as isize
}

fn read_qq_string_bytes(record: &[u8], offset: usize) -> Option<Vec<u8>> {
    let end = offset.checked_add(24)?;
    if end > record.len() {
        return None;
    }
    let tag = record[offset];
    if tag & 1 == 0 {
        let length = (tag as usize) >> 1;
        let data_end = offset.checked_add(1)?.checked_add(length)?;
        return (data_end <= record.len()).then(|| record[offset + 1..data_end].to_vec());
    }
    let length = usize::from_ne_bytes(record[offset + 8..offset + 16].try_into().ok()?);
    if length > MAX_RECEIVE_STRING {
        return None;
    }
    let data =
        usize::from_ne_bytes(record[offset + 16..offset + 24].try_into().ok()?) as *const u8;
    let mut bytes = vec![0u8; length];
    (length == 0 || read_process_memory(data, &mut bytes)).then_some(bytes)
}

unsafe fn qq_string_payload(value: *mut u8, expected_length: usize) -> Option<*mut u8> {
    if value.is_null() {
        return None;
    }
    let tag = unsafe { *value };
    if tag & 1 == 0 {
        ((tag as usize >> 1) == expected_length).then(|| unsafe { value.add(1) })
    } else {
        let length = unsafe { value.add(8).cast::<usize>().read_unaligned() };
        let data = unsafe { value.add(16).cast::<*mut u8>().read_unaligned() };
        (length == expected_length && (!data.is_null() || length == 0)).then_some(data)
    }
}

unsafe fn qq_string_bytes(value: *const u8) -> Option<(*const u8, usize)> {
    if value.is_null() {
        return None;
    }
    let tag = unsafe { *value };
    if tag & 1 == 0 {
        Some((unsafe { value.add(1) }, tag as usize >> 1))
    } else {
        let length = unsafe { value.add(8).cast::<usize>().read_unaligned() };
        let data = unsafe { value.add(16).cast::<*const u8>().read_unaligned() };
        (!data.is_null() || length == 0).then_some((data, length))
    }
}

#[allow(dead_code)]
fn _assert_types(_: Converter, _: Resolver, _: ReceiveHandler) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_encodings_are_consistent() {
        assert_eq!(ldr_literal(17, 2), 0x5800_0040 | 17);
        assert_eq!(br(17), 0xD61F_0220);
        assert_ne!(ldr_literal(16, 2), ldr_literal(17, 2));
    }

    #[test]
    fn pc_relative_detection() {
        assert!(aarch64_pc_relative(0x1400_0000));
        assert!(aarch64_pc_relative(0x9400_0000));
        assert!(aarch64_pc_relative(0x5400_0000));
        assert!(aarch64_pc_relative(0x3400_0000));
        assert!(aarch64_pc_relative(0xB400_0000));
        assert!(aarch64_pc_relative(0x9000_0000));
        assert!(aarch64_pc_relative(0x5800_0040));
        assert!(!aarch64_pc_relative(0xD100_43FF));
        assert!(!aarch64_pc_relative(0xA9BF_7BFD));
    }
}
