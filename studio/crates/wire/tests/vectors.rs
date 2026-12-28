use std::collections::BTreeSet;

use serde::Deserialize;
use serde_json::{Value, json};
use studio_wire::{
    Capability, CapabilityState, Change, ClientFrame, Door, HEADER_BYTES, HostFrame,
    MAX_BLOB_BYTES, MAX_BODY_BYTES, MAX_DEPTH, MAX_INTEGER, MAX_ITEMS, MAX_OFFSET, MAX_VALUES,
    PROTO, Packet, PacketKind, PacketReader, Proto, Resume, Row, Subject, Token, WireError,
    canonical, decode_client, decode_host, encode_client, encode_host, packet,
};

const VECTORS: &str = include_str!("../../../protocol/vectors.json");
const CLIENT_TAGS: [&str; 6] = ["hello", "submit", "press", "read", "blob", "ack"];
const HOST_TAGS: [&str; 8] = [
    "welcome", "snapshot", "delta", "accepted", "refused", "rows", "blobPart", "resync",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Vectors {
    proto: u64,
    client: Vec<Accepted>,
    host: Vec<Accepted>,
    client_rejected: Vec<Rejected>,
    host_rejected: Vec<Rejected>,
    packets: Vec<PacketVector>,
    packets_rejected: Vec<PacketRejected>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Accepted {
    name: String,
    json: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rejected {
    name: String,
    code: String,
    json: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PacketVector {
    name: String,
    kind: String,
    body: String,
    hex: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PacketRejected {
    name: String,
    code: String,
    hex: String,
}

struct Side<'a> {
    trip: fn(&[u8]) -> Result<String, WireError>,
    accepted: &'a [Accepted],
    rejected: &'a [Rejected],
}

fn vectors() -> Vectors {
    serde_json::from_str(VECTORS).unwrap()
}

fn sides(v: &Vectors) -> [Side<'_>; 2] {
    [
        Side {
            trip: client_trip,
            accepted: &v.client,
            rejected: &v.client_rejected,
        },
        Side {
            trip: host_trip,
            accepted: &v.host,
            rejected: &v.host_rejected,
        },
    ]
}

fn client_trip(body: &[u8]) -> Result<String, WireError> {
    encode_client(&decode_client(body)?)
}

fn host_trip(body: &[u8]) -> Result<String, WireError> {
    encode_host(&decode_host(body)?)
}

fn code<T>(result: Result<T, WireError>) -> &'static str {
    match result {
        Ok(_) => "accepted",
        Err(error) => error.code.as_str(),
    }
}

fn find<'a>(cases: &'a [Accepted], name: &str) -> &'a str {
    &cases.iter().find(|case| case.name == name).unwrap().json
}

// These stop compiling when a variant is added without being listed here.
fn client_tag(frame: &ClientFrame) -> &'static str {
    match frame {
        ClientFrame::Hello { .. } => "hello",
        ClientFrame::Submit { .. } => "submit",
        ClientFrame::Press { .. } => "press",
        ClientFrame::Read { .. } => "read",
        ClientFrame::Blob { .. } => "blob",
        ClientFrame::Ack { .. } => "ack",
    }
}

fn host_tag(frame: &HostFrame) -> &'static str {
    match frame {
        HostFrame::Welcome { .. } => "welcome",
        HostFrame::Snapshot { .. } => "snapshot",
        HostFrame::Delta { .. } => "delta",
        HostFrame::Accepted { .. } => "accepted",
        HostFrame::Refused { .. } => "refused",
        HostFrame::Rows { .. } => "rows",
        HostFrame::BlobPart { .. } => "blobPart",
        HostFrame::Resync { .. } => "resync",
    }
}

fn submit(payload: Value) -> ClientFrame {
    ClientFrame::Submit {
        req: "r1".into(),
        tag: "task.create".into(),
        payload,
        expect: None,
    }
}

fn raw(payload: &str) -> String {
    format!(r#"{{"payload":{payload},"req":"r1","t":"submit","tag":"task.create"}}"#)
}

fn hello(token: &str) -> ClientFrame {
    ClientFrame::Hello {
        proto: Proto,
        build: "dev".into(),
        client: "mac-1".into(),
        token: Token(token.into()),
        resume: None,
    }
}

#[test]
fn accepted_vectors_re_encode_byte_for_byte() {
    let v = vectors();
    for side in sides(&v) {
        for case in side.accepted {
            let text = (side.trip)(case.json.as_bytes());
            assert_eq!(text.as_deref(), Ok(case.json.as_str()), "{}", case.name);
        }
    }
}

#[test]
fn rejected_vectors_report_the_listed_code() {
    let v = vectors();
    for side in sides(&v) {
        for case in side.rejected {
            let found = code((side.trip)(case.json.as_bytes()));
            assert_eq!(found, case.code, "{}", case.name);
        }
    }
}

#[test]
fn every_variant_has_accepted_and_rejected_vectors() {
    let v = vectors();
    assert_eq!(v.proto, PROTO);
    let client: BTreeSet<_> = v
        .client
        .iter()
        .map(|case| client_tag(&decode_client(&case.json).unwrap()))
        .collect();
    let host: BTreeSet<_> = v
        .host
        .iter()
        .map(|case| host_tag(&decode_host(&case.json).unwrap()))
        .collect();
    assert_eq!(client, BTreeSet::from(CLIENT_TAGS));
    assert_eq!(host, BTreeSet::from(HOST_TAGS));
    let refuses = |cases: &[Rejected], tag: &str| {
        let member = format!(r#""t":"{tag}""#);
        cases.iter().any(|case| case.json.contains(&member))
    };
    for tag in CLIENT_TAGS {
        assert!(refuses(&v.client_rejected, tag), "{tag}");
    }
    for tag in HOST_TAGS {
        assert!(refuses(&v.host_rejected, tag), "{tag}");
    }
}

#[test]
fn vectors_decode_into_typed_frames() {
    let v = vectors();
    assert_eq!(
        decode_client(find(&v.client, "hello resuming")).unwrap(),
        ClientFrame::Hello {
            proto: Proto,
            build: "1.0.0+ab12".into(),
            client: "web:2".into(),
            token: Token("example-token-01".into()),
            resume: Some(Resume {
                epoch: "e1".into(),
                cursor: "c/9==".into(),
            }),
        }
    );
    let name = "submit with subject, integer bounds, escapes and code point key order";
    assert_eq!(
        decode_client(find(&v.client, name)).unwrap(),
        ClientFrame::Submit {
            req: "r2".into(),
            tag: "task.revise".into(),
            payload: json!({
                "\u{1f600}": null,
                "\u{ff5a}": true,
                "s": "\u{e9}\n\u{1f}\"\\/",
                "n": [-9_007_199_254_740_991_i64, 0, 9_007_199_254_740_991_i64],
            }),
            expect: Some(Subject {
                task: "t1".into(),
                revision: 2,
            }),
        }
    );
    assert_eq!(
        decode_host(find(&v.host, "delta with an update and a tombstone")).unwrap(),
        HostFrame::Delta {
            epoch: "e1".into(),
            from: "c2".into(),
            to: "c3".into(),
            changes: vec![
                Change {
                    table: "tasks".into(),
                    id: "t1".into(),
                    rev: 2,
                    row: Some(serde_json::Map::new()),
                },
                Change {
                    table: "drafts".into(),
                    id: "t1".into(),
                    rev: 3,
                    row: None,
                },
            ],
        }
    );
    assert_eq!(
        decode_host(find(&v.host, "blobPart holding 00 01 02 ff")).unwrap(),
        HostFrame::BlobPart {
            req: "r5".into(),
            offset: 4,
            bytes: vec![0, 1, 2, 255],
            last: false,
        }
    );
}

#[test]
fn a_damaged_frame_is_refused_or_is_itself_canonical() {
    let v = vectors();
    for side in sides(&v) {
        for case in side.accepted {
            let body = case.json.as_bytes();
            for at in 0..body.len() {
                assert!(
                    (side.trip)(&body[..at]).is_err(),
                    "{} cut at {at}",
                    case.name
                );
                for byte in [0x00, b'"', b',', b'0', b'\\', b'}', 0x80] {
                    let mut damaged = body.to_vec();
                    damaged[at] = byte;
                    if let Ok(text) = (side.trip)(&damaged) {
                        assert_eq!(text.as_bytes(), damaged, "{} at {at}", case.name);
                    }
                }
            }
        }
    }
}

#[test]
fn arbitrary_bodies_never_panic() {
    let alphabet = b"{}[]\"\\:,-0159eu.+t \xff";
    let mut state = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = |bound: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % bound as u64) as usize
    };
    for _ in 0..50_000 {
        let length = next(24);
        let body: Vec<u8> = (0..length)
            .map(|_| alphabet[next(alphabet.len())])
            .collect();
        assert!(decode_client(&body).is_err());
        assert!(decode_host(&body).is_err());
        let mut reader = PacketReader::default();
        let _ = reader.read(&mut body.as_slice());
        let _ = reader.end();
    }
}

#[test]
fn checks_run_in_the_written_order() {
    let stray = |opens: usize| format!(",{}", "[".repeat(opens));
    let cases = [
        (raw("01"), "syntax"),
        (raw("-"), "syntax"),
        (raw("-01"), "number"),
        (raw("12345678901234567"), "number"),
        (raw(r#""\u0041""#), "canonical"),
        (raw(r#""\u001F""#), "canonical"),
        (raw(r#""\/""#), "canonical"),
        (raw(r#""\u00zz""#), "syntax"),
        (raw("\"\n\""), "syntax"),
        (raw(r#"{"":1}"#), "key"),
        // The last duplicate wins in both parsers, so the dropped bad key is never seen.
        (raw(r#"{"a":{"":1},"a":1}"#), "canonical"),
        (stray(MAX_DEPTH - 1), "syntax"),
        (stray(MAX_DEPTH), "depth"),
        ("\u{feff}{}".into(), "syntax"),
        (r#"{"cursor":"constructor","t":"ack"}"#.into(), "field"),
        (r#"{"t":1}"#.into(), "tag"),
        (r#"{"proto":0,"t":"hello"}"#.into(), "field"),
        (r#"{"proto":2,"t":"hello","x":1}"#.into(), "version"),
    ];
    for (json, expected) in cases {
        assert_eq!(code(decode_client(&json)), expected, "{json}");
    }
    assert_eq!(code(decode_client(b"\"\xff\"")), "utf8");
    assert_eq!(code(decode_client(b"\xff1.0")), "number");
}

#[test]
fn private_serde_json_keys_are_plain_data() {
    for key in ["RawValue", "Number"] {
        let json = raw(&format!(r#"{{"$serde_json::private::{key}":"1"}}"#));
        assert_eq!(client_trip(json.as_bytes()).as_deref(), Ok(json.as_str()));
    }
}

#[test]
fn nesting_items_and_values_are_bounded_in_both_directions() {
    let both = |payload: Value| {
        let decoded = code(decode_client(raw(&payload.to_string())));
        assert_eq!(code(encode_client(&submit(payload))), decoded);
        decoded
    };
    let deep = |depth: usize| (0..depth).fold(json!(0), |inner, _| json!([inner]));
    assert_eq!(both(deep(MAX_DEPTH - 1)), "accepted");
    assert_eq!(both(deep(MAX_DEPTH)), "depth");
    assert_eq!(code(decode_client("[".repeat(200_000))), "depth");

    assert_eq!(both(json!(vec![0; MAX_ITEMS])), "accepted");
    assert_eq!(both(json!(vec![0; MAX_ITEMS + 1])), "items");

    // Five envelope values and eight inner arrays leave this much room in the last one.
    let room = MAX_VALUES - 5 - 8 - 7 * MAX_ITEMS;
    let grid = |last: usize| {
        let mut rows = vec![vec![0; MAX_ITEMS]; 7];
        rows.push(vec![0; last]);
        json!(rows)
    };
    assert_eq!(both(grid(room)), "accepted");
    assert_eq!(both(grid(room + 1)), "items");
}

#[test]
fn body_size_counts_utf8_bytes() {
    let room = MAX_BODY_BYTES - encode_client(&submit(json!(""))).unwrap().len();
    let full = encode_client(&submit(json!("a".repeat(room)))).unwrap();
    assert_eq!(full.len(), MAX_BODY_BYTES);
    assert_eq!(client_trip(full.as_bytes()), Ok(full));
    let wide = "\u{e9}".repeat(room / 2 + 1);
    assert_eq!(code(decode_client(raw(&format!("\"{wide}\"")))), "size");
    for text in ["a".repeat(room + 1), wide] {
        assert_eq!(code(encode_client(&submit(json!(text)))), "size");
    }
}

#[test]
fn client_field_limits_hold_at_both_edges() {
    let ack = |length: usize| {
        code(encode_client(&ClientFrame::Ack {
            cursor: "c".repeat(length),
        }))
    };
    assert_eq!(
        [ack(0), ack(1), ack(512), ack(513)],
        ["field", "accepted", "accepted", "field"]
    );

    let token = |length: usize| code(encode_client(&hello(&"k".repeat(length))));
    assert_eq!([token(15), token(16)], ["field", "accepted"]);

    let read = |req: usize, query: usize, limit: u64| {
        code(encode_client(&ClientFrame::Read {
            req: "r".repeat(req),
            query: "q".repeat(query),
            args: Value::Null,
            limit,
        }))
    };
    assert_eq!(read(128, 64, 500), "accepted");
    for (req, query, limit) in [(0, 1, 1), (129, 1, 1), (1, 0, 1), (1, 65, 1), (1, 1, 501)] {
        assert_eq!(read(req, query, limit), "field");
    }

    let blob = |offset: u64, length: u64| {
        code(encode_client(&ClientFrame::Blob {
            req: "r1".into(),
            digest: "0a".repeat(32),
            offset,
            length,
        }))
    };
    assert_eq!(blob(MAX_OFFSET, 1), "accepted");
    assert_eq!(blob(MAX_OFFSET + 1, 1), "field");
    assert_eq!(blob(MAX_INTEGER + 1, 1), "number");
    assert_eq!(blob(0, 0), "field");
}

#[test]
fn host_field_limits_hold_at_both_edges() {
    let snapshot = |part: u64, parts: u64, rev: u64| {
        let rows = vec![Row {
            table: "tasks".into(),
            id: "t1".into(),
            rev,
            row: serde_json::Map::new(),
        }];
        code(encode_host(&HostFrame::Snapshot {
            epoch: "e1".into(),
            cursor: "c1".into(),
            part,
            parts,
            rows,
        }))
    };
    assert_eq!(snapshot(4_095, 4_096, MAX_INTEGER), "accepted");
    assert_eq!(snapshot(0, 4_097, 0), "field");
    assert_eq!(snapshot(0, 0, 0), "field");
    assert_eq!(snapshot(0, 1, MAX_INTEGER + 1), "number");

    let refused = |detail: String| {
        code(encode_host(&HostFrame::Refused {
            req: "hello".into(),
            code: "over_limit".into(),
            detail,
        }))
    };
    assert_eq!(refused("\u{e9}".repeat(512)), "accepted");
    assert_eq!(refused("\u{e9}".repeat(513)), "field");

    let welcome = |count: usize| {
        let capabilities = (0..count).map(|index| Capability {
            id: format!("c{index}"),
            state: CapabilityState::Proven,
        });
        code(encode_host(&HostFrame::Welcome {
            proto: Proto,
            epoch: "e1".into(),
            door: Door::Person,
            capabilities: capabilities.collect(),
        }))
    };
    assert_eq!([welcome(64), welcome(65)], ["accepted", "field"]);
}

#[test]
fn identifier_and_name_forms() {
    let run = |run: &str| {
        code(encode_host(&HostFrame::Accepted {
            req: "r1".into(),
            run: run.into(),
            seq: 0,
        }))
    };
    let reason = |reason: &str| {
        code(encode_host(&HostFrame::Resync {
            reason: reason.into(),
        }))
    };
    assert_eq!(run("9a:B.c_d-"), "accepted");
    for bad in [".a", "a/b", "a b", "\u{e9}", "constructor", "__proto__"] {
        assert_eq!(run(bad), "field", "{bad}");
    }
    assert_eq!(reason("a1.b_2-c"), "accepted");
    for bad in ["1a", "A", "a..b", "a.", "-a", "a:b", "prototype"] {
        assert_eq!(reason(bad), "field", "{bad}");
    }
}

#[test]
fn base64_has_one_spelling_and_a_bounded_size() {
    let part = |size: usize| HostFrame::BlobPart {
        req: "r1".into(),
        offset: 0,
        bytes: (0..size).map(|index| (index * 31) as u8).collect(),
        last: true,
    };
    for size in [0, 1, 2, 3, 4, 255, 256, 257, MAX_BLOB_BYTES] {
        assert_eq!(
            decode_host(encode_host(&part(size)).unwrap()),
            Ok(part(size))
        );
    }
    assert_eq!(code(encode_host(&part(MAX_BLOB_BYTES + 1))), "field");

    // Four or two unused bits leave 4 or 16 valid final digits.
    for (head, tail, expected) in [("A", "==", 4), ("AA", "=", 16)] {
        let accepted = (0..128_u8).map(char::from).filter(|&digit| {
            let bytes = format!("{head}{digit}{tail}");
            let json = format!(
                r#"{{"bytes":"{bytes}","last":true,"offset":0,"req":"r1","t":"blobPart"}}"#
            );
            digit != '=' && host_trip(json.as_bytes()) == Ok(json)
        });
        assert_eq!(accepted.count(), expected);
    }
}

#[test]
fn canonical_spelling() {
    let key = |length: usize| code(canonical(&json!({ "k".repeat(length): 1 })));
    assert_eq!([key(128), key(129)], ["accepted", "key"]);
    for value in [
        json!(0.5),
        json!(1.0),
        json!(-0.0),
        json!(MAX_INTEGER + 1),
        json!(u64::MAX),
    ] {
        assert_eq!(code(canonical(&value)), "number", "{value}");
    }
    assert_eq!(code(canonical(&json!({ "constructor": 1 }))), "key");
    assert_eq!(
        canonical(&json!({ "\u{1f600}": 1, "\u{ff5a}": 2, "b": 3, "ab": 4, "a": 5 })).unwrap(),
        "{\"a\":5,\"ab\":4,\"b\":3,\"\u{ff5a}\":2,\"\u{1f600}\":1}"
    );
    assert_eq!(
        canonical(&json!("\0\u{8}\t\n\u{b}\u{c}\r\u{1f}\"\\/\u{7f}\u{2028}")).unwrap(),
        "\"\\u0000\\b\\t\\n\\u000b\\f\\r\\u001f\\\"\\\\/\u{7f}\u{2028}\""
    );
}

#[test]
fn errors_and_debug_output_never_carry_input() {
    let secret = "hunter2 not a token";
    let cases = [
        (
            format!(r#"{{"build":"dev","client":"c1","proto":1,"t":"hello","token":"{secret}"}}"#),
            "field at token",
        ),
        (format!(r#"{{"token":"{secret}"#), "syntax"),
        (
            format!(r#"{{"cursor":"c1","{secret}":1,"t":"ack"}}"#),
            "field",
        ),
    ];
    for (json, message) in cases {
        let error = decode_client(json).unwrap_err();
        assert_eq!(error.to_string(), message);
        assert!(!format!("{error:?}").contains(secret));
    }
    let token = "example-token-01";
    assert!(!format!("{:?}", hello(token)).contains(token));
    let received = Packet {
        kind: PacketKind::Json,
        body: vec![201, 202],
    };
    assert_eq!(format!("{received:?}"), "Packet { kind: Json, length: 2 }");
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

fn read(chunks: &[&[u8]]) -> Result<Vec<Packet>, WireError> {
    let mut reader = PacketReader::default();
    reader.allow_audio();
    let mut got = Vec::new();
    for chunk in chunks {
        let mut input = *chunk;
        while let Some(received) = reader.read(&mut input)? {
            got.push(received);
        }
        assert!(input.is_empty());
    }
    reader.end()?;
    Ok(got)
}

#[test]
fn packets_match_the_vectors_across_every_split() {
    let v = vectors();
    let mut stream = Vec::new();
    let mut expected = Vec::new();
    let mut boundaries = BTreeSet::from([0]);
    for case in &v.packets {
        let kind = match case.kind.as_str() {
            "json" => PacketKind::Json,
            "audio" => PacketKind::Audio,
            other => panic!("unknown kind {other}"),
        };
        let body = hex(&case.body);
        assert_eq!(packet(kind, &body), Ok(hex(&case.hex)), "{}", case.name);
        stream.extend(hex(&case.hex));
        boundaries.insert(stream.len());
        expected.push(Packet { kind, body });
    }
    assert!(expected.iter().any(|item| item.kind == PacketKind::Json));
    assert!(expected.iter().any(|item| item.kind == PacketKind::Audio));

    for first in 0..=stream.len() {
        for second in first..=stream.len() {
            let chunks = [&stream[..first], &stream[first..second], &stream[second..]];
            assert_eq!(read(&chunks).as_ref(), Ok(&expected));
        }
        let whole = boundaries.contains(&first);
        let outcome = if whole { "accepted" } else { "truncated" };
        assert_eq!(code(read(&[&stream[..first]])), outcome);
    }
    let single: Vec<&[u8]> = stream.chunks(1).collect();
    assert_eq!(read(&single), Ok(expected));
}

#[test]
fn rejected_packets_report_the_listed_code() {
    for case in vectors().packets_rejected {
        let bytes = hex(&case.hex);
        assert_eq!(code(read(&[&bytes])), case.code, "{}", case.name);
        let single: Vec<&[u8]> = bytes.chunks(1).collect();
        assert_eq!(code(read(&single)), case.code, "{}", case.name);
    }
}

#[test]
fn audio_needs_negotiation_and_a_failed_reader_stays_closed() {
    let json = packet(PacketKind::Json, r#"{"cursor":"c1","t":"ack"}"#).unwrap();
    let audio = packet(PacketKind::Audio, [1_u8, 2]).unwrap();

    let mut refused = PacketReader::default();
    assert_eq!(code(refused.read(&mut audio.as_slice())), "kind");
    assert_eq!(code(refused.read(&mut json.as_slice())), "closed");
    assert_eq!(refused.end(), Ok(()));

    // The first packet of a chunk can allow the second one.
    let chunk = [json.as_slice(), audio.as_slice()].concat();
    let mut input = chunk.as_slice();
    let mut live = PacketReader::default();
    let mut kinds = Vec::new();
    while let Some(received) = live.read(&mut input).unwrap() {
        kinds.push(received.kind);
        live.allow_audio();
    }
    assert_eq!(kinds, [PacketKind::Json, PacketKind::Audio]);

    assert_eq!(live.end(), Ok(()));
    assert_eq!(code(live.read(&mut json.as_slice())), "closed");
}

#[test]
fn packet_bodies_are_bounded() {
    assert_eq!(code(packet(PacketKind::Json, "")), "size");
    assert_eq!(
        code(packet(PacketKind::Audio, vec![0; MAX_BODY_BYTES + 1])),
        "size"
    );
    let largest = packet(PacketKind::Audio, vec![7; MAX_BODY_BYTES]).unwrap();
    assert_eq!(largest.len(), MAX_BODY_BYTES + HEADER_BYTES);
    let chunks: Vec<&[u8]> = largest.chunks(4_093).collect();
    let got = read(&chunks).unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].body, largest[HEADER_BYTES..]);
}
