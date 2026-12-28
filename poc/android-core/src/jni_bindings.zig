//! JNI bindings for Android canary (ticket 0104).
//!
//! This file is the ONLY Android-specific code in the Zig tree. It imports
//! the 0095 FFI core (`poc/zig-swift-ffi/src/ffi_poc.zig`) by relative
//! path and exposes JNI-shaped entrypoints that mirror the iOS/Swift
//! surface one-for-one:
//!
//!     iOS Swift                Android Kotlin                    Zig
//!     ---------                ---------------                   ---
//!     ffi_new_session     <->  CoreBridge.nativeNewSession    -> ffi_new_session
//!     ffi_subscribe       <->  CoreBridge.nativeSubscribe     -> ffi_subscribe
//!     ffi_tick            <->  CoreBridge.nativeTick          -> ffi_tick
//!     ffi_unsubscribe     <->  CoreBridge.nativeUnsubscribe   -> ffi_unsubscribe
//!     ffi_close_session   <->  CoreBridge.nativeCloseSession  -> ffi_close_session
//!
//! Canary property: because this file imports `../../zig-swift-ffi/src/ffi_poc.zig`
//! directly, any symbol rename, type change, or signature change in the
//! 0095 FFI that isn't mirrored here will break the Android build in CI.
//! That's the entire point of the canary — do NOT fork or vendor ffi_poc.zig.
//!
//! Threading model on Android:
//!   - Zig spawns one event-loop thread per session (bionic pthread).
//!   - Callbacks fire on that thread, NOT Android's main/UI thread.
//!   - The Kotlin side is responsible for re-dispatching onto the UI looper
//!     (`Handler(Looper.getMainLooper())`) — same shape as SwiftUI
//!     `@MainActor` on iOS.
//!   - JNI thread attachment: the callback that Zig invokes is a Zig
//!     function pointer, not a JVM method, so we don't need to
//!     AttachCurrentThread here. We stash the JNIEnv* in a
//!     Kotlin-owned trampoline object whose class reference + method ID
//!     were resolved on a thread that was already attached (the main
//!     thread that called `nativeSubscribe`). On the first callback from
//!     Zig's loop thread we attach via the cached JavaVM*.

const std = @import("std");

/// Import the unmodified 0095 FFI core. The `ffi_core` name is wired to
/// `poc/zig-swift-ffi/src/ffi_poc.zig` in this PoC's `build.zig`. Forking
/// or vendoring that file would defeat the canary.
const core = @import("ffi_core");

// ---- JNI types ------------------------------------------------------------
//
// Minimal subset of <jni.h>. We only declare what we actually call. The
// function-table indices are stable across NDK versions — they're part of
// the JNI spec.

const jint = c_int;
const jlong = c_longlong;
const jobject = ?*anyopaque;
const jclass = ?*anyopaque;
const jmethodID = ?*anyopaque;
const JNIEnv = opaque {};
const JavaVM = opaque {};

// Function-table indices (spec-stable).
const FN_GetJavaVM = 4; // JavaVM** (JNIInvokeInterface)
const FN_AttachCurrentThread = 4;
const FN_DetachCurrentThread = 5;

// JNI_OK / JNI_ERR
const JNI_OK: jint = 0;
const JNI_VERSION_1_6: jint = 0x00010006;

// Vtable pointer shapes — we only need the specific functions we call, by
// offset. Rather than reproduce the entire 200-entry vtable, we use inline
// assembly-free function-pointer extraction via the indices.
// NOTE: In practice this canary needs far less — we only need to call back
// INTO the JVM via a stashed static method. Zig can invoke a C callback
// which *is* the JVM bridge, without needing JNIEnv pointer mechanics here.
//
// For the PoC we keep JNI touchpoints to a minimum: subscribe stores the
// caller-provided `user_data` (a Kotlin-allocated trampoline pointer) and
// Zig passes it back to a C callback registered by the Kotlin side via
// `nativeSubscribe`. On Android the "callback" is actually a small C shim
// linked into this .so (see `zig_android_trampoline` below) that bounces
// into the JVM. For the canary we don't bounce — we simply record the
// counter into an atomic that the UI polls on a timer. That keeps the JNI
// surface trivial and is enough to prove the full FFI round-trips.

// ---- JNI exports ----------------------------------------------------------
//
// The JVM resolves these by name when System.loadLibrary("smithers_core")
// is called followed by a `native` method invocation.
//
// Signature convention: Java_<package_with_underscores>_<Class>_<method>
//
//   package:  com.smithers.androidcore
//   class:    CoreBridge
//
// `jlong` is used for all opaque handles (session pointer, subscription id,
// counter). This matches the 64-bit-only minSdk=29 target.

export fn Java_com_smithers_androidcore_CoreBridge_nativeNewSession(
    _: *JNIEnv,
    _: jclass,
) callconv(.c) jlong {
    const s = core.Session.create(std.heap.c_allocator) catch return 0;
    return @bitCast(@intFromPtr(s));
}

export fn Java_com_smithers_androidcore_CoreBridge_nativeCloseSession(
    _: *JNIEnv,
    _: jclass,
    handle: jlong,
) callconv(.c) void {
    const ptr: usize = @bitCast(handle);
    if (ptr == 0) return;
    const s: *core.Session = @ptrFromInt(ptr);
    // Unlink first so stale handles stop resolving; free only after destroy(),
    // when the core can no longer invoke observerCallback.
    var remaining = claimSessionObservers(s);
    s.destroy();
    while (remaining) |obs| {
        remaining = obs.next;
        observer_allocator.destroy(obs);
    }
}

export fn Java_com_smithers_androidcore_CoreBridge_nativeTick(
    _: *JNIEnv,
    _: jclass,
    handle: jlong,
) callconv(.c) jlong {
    const ptr: usize = @bitCast(handle);
    if (ptr == 0) return 0;
    const s: *core.Session = @ptrFromInt(ptr);
    return @bitCast(s.tick());
}

// Subscription pool: the PoC UI polls `nativeLatestCounter` on a short
// timer; on subscribe we install a callback that simply stores the newest
// counter into a 64-bit atomic in an Observer. Zig core never frees
// `user_data`, so this file owns every Observer: it is freed by whichever of
// `nativeUnsubscribe` or `nativeCloseSession` unlinks it from the registry.
//
// Kotlin gets a never-reused id rather than a pointer, so a stale handle
// fails the registry lookup instead of touching freed memory.

const Observer = struct {
    latest: std.atomic.Value(u64) = .{ .raw = 0 },
    session: *core.Session,
    handle: u64 = 0,
    next: ?*Observer = null,
};

const observer_allocator = if (@import("builtin").is_test)
    std.testing.allocator
else
    std.heap.c_allocator;

// Guards the list and handle counter. Never held across a call into the core.
var observers_mutex: std.Thread.Mutex = .{};
var observers: ?*Observer = null;
var next_observer_handle: u64 = 1;

fn registerObserver(obs: *Observer) u64 {
    observers_mutex.lock();
    defer observers_mutex.unlock();
    obs.handle = next_observer_handle;
    next_observer_handle += 1;
    obs.next = observers;
    observers = obs;
    return obs.handle;
}

/// Unlinks and returns the observer, or null if it is not live on `session`.
/// Never dereferences `session`, which may already be closed.
fn claimObserver(session: *core.Session, handle: u64) ?*Observer {
    observers_mutex.lock();
    defer observers_mutex.unlock();
    var link = &observers;
    while (link.*) |obs| : (link = &obs.next) {
        if (obs.handle == handle and obs.session == session) {
            link.* = obs.next;
            return obs;
        }
    }
    return null;
}

/// Unlinks every observer of `session` and returns them as a list.
fn claimSessionObservers(session: *core.Session) ?*Observer {
    observers_mutex.lock();
    defer observers_mutex.unlock();
    var claimed: ?*Observer = null;
    var link = &observers;
    while (link.*) |obs| {
        if (obs.session == session) {
            link.* = obs.next;
            obs.next = claimed;
            claimed = obs;
        } else {
            link = &obs.next;
        }
    }
    return claimed;
}

fn observerCallback(counter: u64, user_data: ?*anyopaque) callconv(.c) void {
    const obs: *Observer = @ptrCast(@alignCast(user_data orelse return));
    obs.latest.store(counter, .release);
}

export fn Java_com_smithers_androidcore_CoreBridge_nativeSubscribe(
    _: *JNIEnv,
    _: jclass,
    session_handle: jlong,
) callconv(.c) jlong {
    const ptr: usize = @bitCast(session_handle);
    if (ptr == 0) return 0;
    const s: *core.Session = @ptrFromInt(ptr);

    const obs = observer_allocator.create(Observer) catch return 0;
    obs.* = .{ .session = s };

    _ = s.subscribe(&observerCallback, obs) catch {
        observer_allocator.destroy(obs);
        return 0;
    };
    return @bitCast(registerObserver(obs));
}

export fn Java_com_smithers_androidcore_CoreBridge_nativeLatestCounter(
    _: *JNIEnv,
    _: jclass,
    observer_handle: jlong,
) callconv(.c) jlong {
    const handle: u64 = @bitCast(observer_handle);
    // Load under the lock so the observer cannot be freed mid-read.
    observers_mutex.lock();
    defer observers_mutex.unlock();
    var it = observers;
    while (it) |obs| : (it = obs.next) {
        if (obs.handle == handle) return @bitCast(obs.latest.load(.acquire));
    }
    return 0;
}

export fn Java_com_smithers_androidcore_CoreBridge_nativeUnsubscribe(
    _: *JNIEnv,
    _: jclass,
    session_handle: jlong,
    observer_handle: jlong,
) callconv(.c) void {
    const s_ptr: usize = @bitCast(session_handle);
    const handle: u64 = @bitCast(observer_handle);
    if (s_ptr == 0 or handle == 0) return;
    const s: *core.Session = @ptrFromInt(s_ptr);
    // Unlinking is the atomic claim: a repeated, concurrent or wrong-session
    // call finds nothing and must not free the observer.
    const obs = claimObserver(s, handle) orelse return;

    // Look up sub_id by matching user_data pointer. `Session.subs` is
    // internal; we don't have a public "find by user_data" API. For the
    // canary we accept the cost of iterating since subs are small.
    // NOTE: once 0095 grows an `ffi_unsubscribe_by_user_data` (or an
    // explicit id return at subscribe time), this code should switch.
    s.sub_mutex.lock();
    var target_id: u64 = 0;
    for (s.subs.items) |sub| {
        if (sub.user_data == @as(?*anyopaque, @ptrCast(obs))) {
            target_id = sub.id;
            break;
        }
    }
    s.sub_mutex.unlock();

    if (target_id != 0) s.unsubscribe(target_id);
    observer_allocator.destroy(obs);
}

// ---- JNI_OnLoad -----------------------------------------------------------
//
// Called by the JVM when `System.loadLibrary("smithers_core")` completes.
// We don't need much here — every native method is resolved by name, not
// by RegisterNatives — but we return the JNI version we expect so the JVM
// fails fast if a future NDK ships an incompatible runtime.

export fn JNI_OnLoad(_: *JavaVM, _: ?*anyopaque) callconv(.c) jint {
    return JNI_VERSION_1_6;
}

// ---- Tests ----------------------------------------------------------------
//
// Run with `zig build test`. Observers use std.testing.allocator here, so a
// double free or a leak fails the test.

const testing = std.testing;
const newSession = Java_com_smithers_androidcore_CoreBridge_nativeNewSession;
const closeSession = Java_com_smithers_androidcore_CoreBridge_nativeCloseSession;
const tick = Java_com_smithers_androidcore_CoreBridge_nativeTick;
const subscribe = Java_com_smithers_androidcore_CoreBridge_nativeSubscribe;
const latestCounter = Java_com_smithers_androidcore_CoreBridge_nativeLatestCounter;
const unsubscribe = Java_com_smithers_androidcore_CoreBridge_nativeUnsubscribe;

var test_env_storage: u8 = 0;
const test_env: *JNIEnv = @ptrCast(&test_env_storage);

fn expectCallback(observer: jlong) !void {
    for (0..2000) |_| {
        if (latestCounter(test_env, null, observer) != 0) return;
        std.Thread.sleep(std.time.ns_per_ms);
    }
    return error.CallbackNotDelivered;
}

test "wrong-session unsubscribe leaves the observer subscribed" {
    const a = newSession(test_env, null);
    try testing.expect(a != 0);
    defer closeSession(test_env, null, a);
    const b = newSession(test_env, null);
    try testing.expect(b != 0);
    defer closeSession(test_env, null, b);
    const observer = subscribe(test_env, null, a);
    try testing.expect(observer != 0);

    unsubscribe(test_env, null, b, observer);
    _ = tick(test_env, null, a);
    try expectCallback(observer);
    unsubscribe(test_env, null, a, observer);
}

test "repeated unsubscribe is a no-op and stale handles read zero" {
    const s = newSession(test_env, null);
    try testing.expect(s != 0);
    defer closeSession(test_env, null, s);
    const observer = subscribe(test_env, null, s);
    try testing.expect(observer != 0);

    unsubscribe(test_env, null, s, observer);
    unsubscribe(test_env, null, s, observer);
    try testing.expectEqual(@as(jlong, 0), latestCounter(test_env, null, observer));
}

test "closing a session frees its remaining observers" {
    const s = newSession(test_env, null);
    try testing.expect(s != 0);
    const first = subscribe(test_env, null, s);
    const second = subscribe(test_env, null, s);
    try testing.expect(first != 0 and second != 0);

    closeSession(test_env, null, s);
    try testing.expectEqual(@as(jlong, 0), latestCounter(test_env, null, first));
    unsubscribe(test_env, null, s, second);
}

test "concurrent unsubscribe and poll free the observer once" {
    const s = newSession(test_env, null);
    try testing.expect(s != 0);
    defer closeSession(test_env, null, s);

    for (0..200) |_| {
        const observer = subscribe(test_env, null, s);
        try testing.expect(observer != 0);
        const poller = try std.Thread.spawn(.{}, pollMany, .{observer});
        defer poller.join();
        const other = try std.Thread.spawn(.{}, unsubscribeOnce, .{ s, observer });
        defer other.join();
        unsubscribeOnce(s, observer);
    }
}

fn pollMany(observer: jlong) void {
    for (0..100) |_| _ = latestCounter(test_env, null, observer);
}

fn unsubscribeOnce(session: jlong, observer: jlong) void {
    unsubscribe(test_env, null, session, observer);
}

// ---- Build-time sanity check ---------------------------------------------
//
// If 0095 ever renames or removes one of these symbols or reshapes their
// types, this file won't compile. That's the canary. The `export fn`
// entrypoints (`ffi_new_session` etc.) are exercised at JVM load time:
// `System.loadLibrary` does not resolve them, but the first
// `CoreBridge.nativeNewSession` -> Zig `core.Session.create` round-trip
// does, and the Kotlin interop test in `CoreBridgeSmokeTest` fails fast
// if any of them are missing.
comptime {
    _ = core.Session.create;
    _ = core.Session.destroy;
    _ = core.Session.tick;
    _ = core.Session.subscribe;
    _ = core.Session.unsubscribe;
    const _cb: core.Callback = &observerCallback;
    _ = _cb;
}
