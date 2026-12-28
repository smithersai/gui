//! The rules of docs/PROTOCOL.md and the promises of the header, one by one.
const std = @import("std");
const core_module = @import("core");
const rig_file = @import("rig.zig");
const Rig = rig_file.Rig;
const abi = core_module.abi;
const Flag = abi.Flag;
const testing = std.testing;
const gpa = testing.allocator;
const prefix = rig_file.id_prefix;

const welcome = "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":10}";
const snapshot = "{\"t\":\"rows\",\"cursor\":10,\"full\":true,\"put\":[]}";

test "hello carries the client, the token and no resume at first" {
    var rig: Rig = try .init(gpa);
    defer rig.deinit();
    try testing.expectEqual(.closed, rig.core.link.state);
    try rig.expectSilence();
    try rig.core.opened("a \"token\"");
    try testing.expectEqual(.opening, rig.core.link.state);
    try testing.expectError(error.Order, rig.core.opened("again"));
    try rig.expectOut("{\"t\":\"hello\",\"v\":1,\"client\":\"01234567-89ab-cdef-fedc-ba9876543210\",\"token\":\"a \\\"token\\\"\"}");
    try rig.expectSilence();
    try testing.expectEqual(0, rig.core.link.token.items.len);
}

test "rule 1: the welcome comes first and once" {
    var rig: Rig = try .init(gpa);
    defer rig.deinit();
    try rig.refuse(error.Order, welcome); // No socket.
    try rig.core.opened("");
    try rig.refuse(error.Order, welcome); // No hello yet.
    try rig.drain();
    try rig.refuse(error.Order, snapshot);
    try rig.refuse(error.Order, "{\"t\":\"later\"}");
    try rig.refuse(error.Version, "{\"t\":\"welcome\",\"v\":2,\"epoch\":\"e1\",\"cursor\":10}");
    try rig.refuse(error.Frame, "{\"t\":\"welcome\",\"v\":1,\"cursor\":10}");
    try rig.refuse(error.Frame, "{\"t\":\"welcome\",\"v\":1,\"epoch\":\"\",\"cursor\":10}");
    try rig.feed(welcome);
    try testing.expectEqual(.live, rig.core.link.state);
    try testing.expectEqualStrings(welcome, rig.core.welcome.items);
    try rig.refuse(error.Order, welcome);
    try rig.feed("{\"t\":\"later\",\"x\":[1]}"); // A message of a newer host.
    try rig.feed("{\"t\":\"pong\",\"n\":7}");
}

test "rule 2: a full frame replaces every table, and comes before any other rows" {
    var rig: Rig = try .init(gpa);
    defer rig.deinit();
    try rig.core.opened("");
    try rig.drain();
    try rig.feed(welcome);
    try rig.refuse(error.Order, "{\"t\":\"rows\",\"cursor\":11,\"put\":[]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":10,\"full\":true,\"put\":[[\"run\",\"r_1\",4,{\"at\":5}],[\"space\",\"s_1\",1,{\"at\":1}]]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"full\":true,\"put\":[[\"run\",\"r_2\",1,{\"at\":6}]]}");
    try testing.expectEqual(1, rig.core.tableOf(1).?.count());
    try testing.expectEqual(0, rig.core.tableOf(0).?.count());
    try testing.expectEqual(11, rig.core.link.cursor);
}

test "tables: order, revision, deletion and unknown tables" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    const run = rig.core.tableOf(1).?;
    const rev = run.rev;
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"b\",2,{\"at\":5}],[\"run\",\"a\",2,{\"at\":5}],[\"run\",\"c\",2,{\"at\":9}],[\"later\",\"x\",1,{}]]}");
    try testing.expectEqual(rev + 1, run.rev);
    try expectTable(&rig, 1, "c a b ");
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"run\",\"b\",2,{\"at\":99}],[\"run\",\"b\",1,{\"at\":99}]]}");
    try testing.expectEqual(rev + 1, run.rev); // Rule 4: nothing newer.
    try rig.feed("{\"t\":\"rows\",\"cursor\":13,\"put\":[[\"run\",\"b\",3,{\"at\":99}]],\"del\":[[\"run\",\"c\"],[\"run\",\"zz\"]]}");
    try expectTable(&rig, 1, "b a ");
    try rig.feed("{\"t\":\"rows\",\"cursor\":14,\"put\":[[\"run\",\"\\u0063\",1,{\"at\":7}]]}");
    try expectTable(&rig, 1, "b c a ");
    try testing.expectEqual(null, rig.core.tableOf(7));
}

fn expectTable(rig: *Rig, number: u32, want: []const u8) !void {
    const table = rig.core.tableOf(number).?;
    var have: std.ArrayList(u8) = .empty;
    defer have.deinit(gpa);
    for (table.order.items) |row| try have.print(gpa, "{s} ", .{rig.core.blob.get(table.rows.items(.id)[row])});
    try testing.expectEqualStrings(want, have.items);
}

test "rule 3: items count only for a watched scope and after its page" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    const timeline = try rig.core.openTimeline("s_1");
    try testing.expectEqual(timeline, try rig.core.openTimeline("s_1"));
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"limit\":200}");
    try rig.expectSilence();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"i_9\",1,{\"scope\":\"s_1\",\"n\":9,\"kind\":\"note\"}]]}");
    try rig.expectRows(timeline, "");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":9,\"kind\":\"note\",\"len\":2},\"hi\"],[\"i_3\",1,{\"n\":3,\"kind\":\"say\"},\"# T\\nx\"]],\"more\":true}");
    try rig.expectRows(timeline, "11:T|10:x|33:hi");
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"item\",\"i_12\",1,{\"scope\":\"s_1\",\"n\":12,\"kind\":\"run\"}],[\"item\",\"j\",1,{\"scope\":\"s_2\",\"n\":1,\"kind\":\"run\"}]]}");
    try rig.expectRows(timeline, "11:T|10:x|33:hi|30:");
    // Older than what is held while more exists: the older page will bring it.
    try rig.feed("{\"t\":\"rows\",\"cursor\":13,\"put\":[[\"item\",\"i_1\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"run\"}]]}");
    try rig.expectRows(timeline, "11:T|10:x|33:hi|30:");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_2\",\"items\":[[\"j\",1,{\"n\":1},\"\"]]}"); // Nobody asked.
    try testing.expectEqual(1, rig.core.items.rows.items(.count)[rig.core.items.slotOf(rig.core.timelineAt(timeline).?.rows.items[3].item).?]);
}

test "older pages: one at a time, and only while there is more" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    const timeline = try rig.core.openTimeline("s_1");
    try testing.expect(!rig.core.moreTimeline(timeline)); // The first page is not here.
    try rig.drain();
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":9,\"kind\":\"note\"},\"9\"]],\"more\":true}");
    try testing.expect(rig.core.moreTimeline(timeline));
    try testing.expect(rig.core.moreTimeline(timeline));
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"before\":9,\"limit\":200}");
    try rig.expectSilence();
    const key = rig.core.timelineAt(timeline).?.rows.items[0].key;
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_7\",1,{\"n\":7,\"kind\":\"note\"},\"7\"],[\"i_8\",1,{\"n\":8,\"kind\":\"note\"},\"8\"]],\"more\":false}");
    try rig.expectRows(timeline, "33:7|33:8|33:9");
    try testing.expectEqual(2, rig.core.rowIndex(timeline, key));
    try testing.expect(!rig.core.moreTimeline(timeline));
    try testing.expect(!rig.core.moreTimeline(12345));
}

test "older pages: deleting everything held does not hide the items before it" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    const timeline = try rig.core.openTimeline("s_1");
    try rig.drain();
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":9,\"kind\":\"note\"},\"9\"]],\"more\":true}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"del\":[[\"item\",\"i_9\"]]}");
    // i_4 changed, and what lies between it and i_9 is unknown. It comes with its page.
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"item\",\"i_4\",2,{\"scope\":\"s_1\",\"n\":4,\"kind\":\"note\"}]]}");
    try rig.expectRows(timeline, "");
    try rig.feed("{\"t\":\"rows\",\"cursor\":13,\"put\":[[\"item\",\"i_10\",1,{\"scope\":\"s_1\",\"n\":10,\"kind\":\"note\"}]]}");
    try rig.expectRows(timeline, "33:");
    try rig.feed("{\"t\":\"rows\",\"cursor\":14,\"del\":[[\"item\",\"i_10\"]]}");
    try testing.expect(rig.core.moreTimeline(timeline));
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"before\":9,\"limit\":200}");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_4\",2,{\"n\":4,\"kind\":\"note\"},\"4\"],[\"i_6\",1,{\"n\":6,\"kind\":\"note\"},\"6\"]],\"more\":true}");
    try rig.expectRows(timeline, "33:4|33:6");
    // A page without items is the end, whatever it says about more.
    try testing.expect(rig.core.moreTimeline(timeline));
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"before\":4,\"limit\":200}");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[],\"more\":true}");
    try testing.expect(!rig.core.moreTimeline(timeline));
}

test "a page for a timeline that was closed is not the page of the one opened after it" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    const first = try rig.core.openTimeline("s_1");
    try rig.drain();
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":9,\"kind\":\"note\"},\"9\"]],\"more\":true}");
    try testing.expect(rig.core.moreTimeline(first));
    try rig.drain();
    rig.core.closeTimeline(first);
    const second = try rig.core.openTimeline("s_1");
    try testing.expect(first != second);
    try rig.expectOut("{\"t\":\"unwatch\",\"scope\":\"s_1\"}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"limit\":200}");
    // The answer to the older page of the first one. Frames do not say which request they answer.
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_2\",1,{\"n\":2,\"kind\":\"note\"},\"2\"]],\"more\":false}");
    try rig.expectRows(second, "");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":9,\"kind\":\"note\"},\"9\"]],\"more\":true}");
    try rig.expectRows(second, "33:9");
    try testing.expect(rig.core.moreTimeline(second));
    // The first one has let go of its place, and so does one whose answer never comes.
    rig.core.closeTimeline(second);
    try rig.drain();
    _ = try rig.core.openTimeline("s_2");
    try rig.drain();
    rig.core.closeTimeline(try rig.core.openTimeline("s_2"));
    try rig.drain();
    rig.core.closed(0, 0);
    for (rig.core.timelines.items) |timeline| try testing.expect(timeline.use == .free);
}

test "rule 4: an item keeps the row with the higher revision" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",5,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"tool\",\"x\":1}]]}");
    const row = &rig.core.timelineAt(timeline).?.rows.items[0];
    const version = row.version;
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"item\",\"a\",5,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"tool\",\"x\":2}]]}");
    try testing.expectEqual(version, row.version);
    try rig.feed("{\"t\":\"rows\",\"cursor\":13,\"put\":[[\"item\",\"a\",6,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"tool\",\"x\":3}]]}");
    try testing.expect(row.version != version);
    const slot = rig.core.items.slotOf(row.item).?;
    try testing.expectEqualStrings("{\"scope\":\"s_1\",\"n\":1,\"kind\":\"tool\",\"x\":3}", rig.core.blob.get(rig.core.items.rows.items(.json)[slot]));
    // Twice in one frame: the higher one wins, in any order.
    try rig.feed("{\"t\":\"rows\",\"cursor\":14,\"put\":[[\"item\",\"b\",9,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"ask\"}],[\"item\",\"b\",8,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"run\"}]]}");
    try rig.expectRows(timeline, "34:|32:");
    try rig.feed("{\"t\":\"rows\",\"cursor\":15,\"put\":[[\"item\",\"c\",1,{\"scope\":\"s_1\",\"n\":3,\"kind\":\"ask\"}]],\"del\":[[\"item\",\"c\"],[\"item\",\"a\"],[\"item\",\"nobody\"]]}");
    try rig.expectRows(timeline, "32:");
}

test "rule 5: text applies at the held length, skips an overlap and asks once about a gap" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"text\",\"item\":\"nobody\",\"at\":0,\"s\":\"x\"}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\",\"live\":true}]]}");
    try rig.expectRows(timeline, "10:"); // A place for the caret.
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":0,\"s\":\"Hello\"}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":3,\"s\":\"lo wor\"}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":1,\"s\":\"el\"}");
    try rig.expectRows(timeline, "10:Hello wor");
    try rig.expectSilence();
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":20,\"s\":\"far\"}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":21,\"s\":\"far\"}");
    try rig.expectOut("{\"t\":\"need\",\"item\":\"a\",\"at\":9}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":22,\"s\":\"far\"}");
    try rig.expectSilence();
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":9,\"s\":\"ld\\n\\n- \\u00e9\"}");
    try rig.expectRows(timeline, "10:Hello world|12:é");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":99,\"s\":\"far\"}");
    try rig.expectOut("{\"t\":\"need\",\"item\":\"a\",\"at\":17}");
    // Rule 8: this overlap ends in the middle of the é.
    try rig.refuse(error.Frame, "{\"t\":\"text\",\"item\":\"a\",\"at\":14,\"s\":\"--éx\"}");
}

test "an item that is finished but short of its length is asked for" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\",\"live\":true,\"len\":9}]]}");
    try rig.expectSilence();
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":0,\"s\":\"abc\"}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"item\",\"a\",2,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\",\"live\":false,\"len\":9}]]}");
    try rig.expectOut("{\"t\":\"need\",\"item\":\"a\",\"at\":3}");
    try rig.expectRows(timeline, "10:abc");
}

test "rule 6: a gap in the cursor is an error, an old frame is not" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    try rig.refuse(error.Order, "{\"t\":\"rows\",\"cursor\":12,\"put\":[]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}]]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"del\":[[\"run\",\"a\"]]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":3,\"full\":true,\"put\":[]}");
    try expectTable(&rig, 1, "a ");
    try testing.expectEqual(11, rig.core.link.cursor);
}

test "a cursor at the end of its range is just a number" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":18446744073709551615,\"full\":true,\"put\":[]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":18446744073709551615,\"put\":[]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":0,\"put\":[]}");
    try testing.expectEqual(std.math.maxInt(u64), rig.core.link.cursor);
}

test "rule 7: an accepted resume keeps the tables and watches again" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}],[\"item\",\"i_1\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"note\"}],[\"item\",\"i_2\",1,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"note\"}]]}");
    rig.core.closed(1000, 0);
    try testing.expectEqual(1000, rig.core.link.retryAt());
    try rig.core.opened("t");
    try testing.expectEqual(0, rig.core.link.retryAt());
    try rig.expectOut("{\"t\":\"hello\",\"v\":1,\"client\":\"01234567-89ab-cdef-fedc-ba9876543210\",\"token\":\"t\",\"resume\":{\"epoch\":\"e1\",\"cursor\":11}}");
    try rig.expectSilence();
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":13}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"limit\":200}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"run\",\"b\",1,{}]],\"del\":[[\"item\",\"i_1\"]]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":13,\"put\":[]}");
    try expectTable(&rig, 1, "a b ");
    try rig.expectRows(timeline, "33:");
    // The page starts behind the newest item that was held, so what lies between is unknown.
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":9,\"kind\":\"note\"},\"nine\"]],\"more\":true}");
    try rig.expectRows(timeline, "33:nine");
    try testing.expect(rig.core.timelineAt(timeline).?.more);
}

test "rule 7: a page that reaches back to the held items joins them" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"i_1\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"note\"}],[\"item\",\"i_2\",1,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"note\"}],[\"item\",\"i_3\",1,{\"scope\":\"s_1\",\"n\":3,\"kind\":\"note\"}]]}");
    rig.core.closed(0, 0);
    try rig.core.opened("");
    try rig.drain();
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":11}");
    try rig.drain();
    // i_3 is gone and i_4 is new. i_1 is older than the page and stays.
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_4\",1,{\"n\":4,\"kind\":\"note\"},\"4\"],[\"i_2\",2,{\"n\":2,\"kind\":\"note\"},\"2\"]],\"more\":true}");
    try rig.expectRows(timeline, "33:|33:2|33:4");
    try testing.expect(!rig.core.timelineAt(timeline).?.more); // i_1 was the first of all.
}

test "rule 7: a live item behind the newest page is read again, because it may have ended" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"i_1\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\",\"live\":true}],[\"item\",\"i_2\",1,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"note\"}],[\"item\",\"i_3\",1,{\"scope\":\"s_1\",\"n\":3,\"kind\":\"note\"}]]}");
    rig.core.closed(0, 0);
    try rig.core.opened("");
    try rig.drain();
    // i_1 ended in between. The host leaves items out of the rows that a resume brings.
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":11}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"put\":[]}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"limit\":200}");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_3\",1,{\"n\":3,\"kind\":\"note\"},\"\"]],\"more\":true}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"before\":3,\"limit\":200}");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_2\",1,{\"n\":2,\"kind\":\"note\"},\"\"]],\"more\":true}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"before\":2,\"limit\":200}");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_1\",2,{\"n\":1,\"kind\":\"say\",\"len\":4},\"Done\"]],\"more\":false}");
    try rig.expectSilence();
    try rig.expectRows(timeline, "10:Done|33:|33:");
    try testing.expectEqual(Flag.first | Flag.last, rig.core.timelineAt(timeline).?.rows.items[0].flags);
}

test "rule 7: a refused resume replaces everything, and rows stay on screen until then" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",9,{}],[\"item\",\"i_1\",9,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"note\"}],[\"item\",\"i_2\",9,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"note\"}]]}");
    try rig.feed("{\"t\":\"text\",\"item\":\"i_2\",\"at\":0,\"s\":\"old text\"}");
    const key = rig.core.timelineAt(timeline).?.rows.items[1].key;
    rig.core.closed(0, 0);
    try rig.core.opened("");
    try rig.drain();
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":50}");
    try rig.drain();
    try rig.feed("{\"t\":\"rows\",\"cursor\":50,\"full\":true,\"put\":[[\"run\",\"a\",1,{}]]}");
    try rig.expectRows(timeline, "33:|33:old text");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_2\",1,{\"n\":2,\"kind\":\"note\"},\"new\"]],\"more\":true}");
    try rig.expectRows(timeline, "33:new");
    try testing.expectEqual(0, rig.core.rowIndex(timeline, key));
}

test "a new epoch clears the items, and not the messages that wait" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",9,{}],[\"item\",\"i_1\",9,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"note\"}]]}");
    _ = try rig.core.say(timeline, "mine", "");
    rig.core.closed(0, 0);
    try rig.core.opened("");
    try rig.drain();
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e2\",\"cursor\":1}");
    try rig.expectRows(timeline, "1:mine");
    try expectTable(&rig, 1, "a ");
    try rig.refuse(error.Order, "{\"t\":\"rows\",\"cursor\":2,\"put\":[]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":1,\"full\":true,\"put\":[]}");
    try expectTable(&rig, 1, "");
}

test "rule 9 and malformed frames are refused as a whole" {
    var rig, _ = try Rig.watching(gpa);
    defer rig.deinit();
    const long = try gpa.alloc(u8, core_module.limits.frame_bytes_max + 1);
    defer gpa.free(long);
    @memset(long, ' ');
    try rig.refuse(error.Limit, long);
    const bad = [_][]const u8{
        "",                                                                                                 "[]",
        "{\"t\":1}",                                                                                        "{\"x\":1}",
        "{\"t\":\"pong\"} x",                                                                               "{\"t\":\"pong\"",
        "{\"t\":\"pong\",\"s\":\"\xff\"}",                                                                  "{\"t\":\"text\",\"item\":\"a\",\"at\":-1,\"s\":\"\"}",
        "{\"t\":\"text\",\"item\":\"\",\"at\":1,\"s\":\"\"}",                                               "{\"t\":\"text\",\"item\":\"a\",\"at\":1}",
        "{\"t\":\"done\",\"id\":\"x\"}",                                                                    "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":{}}",
        "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"a\",1,{}]]}",                                      "{\"t\":\"page\",\"scope\":\"s_1\",\"more\":1,\"items\":[]}",
        "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"a\",1,{\"n\":1},\"\"],[\"a\",2,{\"n\":2},\"\"]]}", "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"a\",1,{\"n\":1},\"\"],[\"b\",2,{\"n\":1},\"\"]]}",
        "{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"a\",1,{\"n\":9223372036854775808},\"\"]]}",        "{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}],[\"run\",\"b\",1]]}",
        "{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}],[\"run\",\"b\",1,[]]]}",               "{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}],[\"item\",\"b\",1,{\"scope\":\"s_1\"}]]}",
        "{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}]],\"del\":[[\"run\"]]}",                "{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1}],[\"item\",\"b\",1,{\"scope\":\"s_1\",\"n\":1}]]}",
    };
    for (bad) |frame| try rig.refuse(error.Frame, frame);
    const id: [257]u8 = @splat('x');
    try rig.refuse(error.Limit, "{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"run\",\"a\",1,{}],[\"run\",\"" ++ id ++ "\",1,{}]]}");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1}]]}");
    try rig.refuse(error.Frame, "{\"t\":\"rows\",\"cursor\":12,\"put\":[[\"item\",\"b\",1,{\"scope\":\"s_1\",\"n\":1}]]}");
}

test "say draws at once, and the host's row takes its place under the same key" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    const op = try rig.core.say(timeline, "Hi \"you\"\n", "phone");
    try testing.expectEqual(1, op);
    try rig.expectRows(timeline, "1:Hi \"you\"\n");
    const lines = rig.core.timelineAt(timeline).?;
    const drawn = lines.rows.items[0];
    try testing.expectEqual(Flag.pending | Flag.first | Flag.last, drawn.flags);
    const slot = rig.core.items.slotOf(drawn.item).?;
    try testing.expectEqualStrings("{\"scope\":\"s_1\",\"kind\":\"you\",\"cid\":\"" ++ prefix ++ "1\",\"via\":\"phone\",\"op\":1}", rig.core.blob.get(rig.core.items.rows.items(.json)[slot]));
    try rig.expectOut("{\"t\":\"op\",\"id\":\"" ++ prefix ++ "1\",\"name\":\"say\",\"args\":{\"scope\":\"s_1\",\"text\":\"Hi \\\"you\\\"\\n\",\"via\":\"phone\"}}");
    try rig.expectSilence();
    _ = try rig.core.say(timeline, "Second", "");
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"i_1\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"you\",\"len\":9,\"cid\":\"" ++ prefix ++ "1\"}],[\"item\",\"i_2\",1,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"say\",\"live\":true}]]}");
    try rig.expectRows(timeline, "1:Hi \"you\"\n|10:|1:Second");
    try testing.expectEqual(drawn.key, lines.rows.items[0].key);
    try testing.expectEqual(Flag.first | Flag.last, lines.rows.items[0].flags);
    const version = lines.rows.items[0].version;
    // The host's text is the same, so nothing is drawn again.
    try rig.feed("{\"t\":\"text\",\"item\":\"i_1\",\"at\":0,\"s\":\"Hi \\\"you\\\"\\n\"}");
    try testing.expectEqual(version, lines.rows.items[0].version);
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "1\",\"ok\":true,\"value\":null}");
    var reply: []const u8 = "";
    try testing.expectEqual(1, core_module.say.result(rig.core, op, &reply));
    try testing.expectEqualStrings("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "1\",\"ok\":true,\"value\":null}", reply);
    rig.core.forget(op);
    try testing.expectEqual(-1, core_module.say.result(rig.core, op, &reply));
}

test "the host's version of a message wins over the local copy" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    _ = try rig.core.say(timeline, "  hello  ", "");
    try rig.drain();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"i_1\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"you\",\"len\":5,\"cid\":\"" ++ prefix ++ "1\"}]]}");
    try rig.expectOut("{\"t\":\"need\",\"item\":\"i_1\",\"at\":0}");
    try rig.feed("{\"t\":\"text\",\"item\":\"i_1\",\"at\":0,\"s\":\"hello\"}");
    try rig.expectRows(timeline, "1:hello");
    try rig.feed("{\"t\":\"text\",\"item\":\"i_1\",\"at\":5,\"s\":\"!\"}");
    try rig.expectRows(timeline, "1:hello!");
}

test "a row with the same cid in another conversation leaves the message alone" {
    var rig, const space = try Rig.watching(gpa);
    defer rig.deinit();
    const step = try rig.core.openTimeline("r_1/work");
    _ = try rig.core.say(step, "go on", "");
    try rig.drain();
    try rig.expectRows(step, "1:go on");
    // The host starts a run for these words. Its row is in the space and may come first.
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"i_2\",1,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"run\",\"cid\":\"" ++ prefix ++ "1\"}]]}");
    try rig.expectRows(space, "30:");
    const drawn = rig.core.timelineAt(step).?.rows.items[0];
    try testing.expect(drawn.flags & Flag.pending != 0);
    try rig.feed("{\"t\":\"page\",\"scope\":\"r_1/work\",\"items\":[[\"i_1\",1,{\"n\":1,\"kind\":\"you\",\"len\":5,\"cid\":\"" ++ prefix ++ "1\"},\"go on\"]],\"more\":false}");
    try rig.expectRows(step, "1:go on");
    const settled = rig.core.timelineAt(step).?.rows.items[0];
    try testing.expectEqual(drawn.key, settled.key);
    try testing.expect(settled.flags & Flag.pending == 0);
}

test "a failed message keeps its text, survives a closed timeline and goes when it is forgotten" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    const op = try rig.core.say(timeline, "keep me", "");
    try rig.drain();
    rig.core.forget(op); // Too early to lose the text if it fails.
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "1\",\"ok\":false,\"code\":\"stale\",\"text\":\"No.\"}");
    try testing.expectEqual(Flag.failed | Flag.first | Flag.last, rig.core.timelineAt(timeline).?.rows.items[0].flags);
    rig.core.closeTimeline(timeline);
    try testing.expectEqual(null, rig.core.timelineAt(timeline));
    const again = try rig.core.openTimeline("s_1");
    try testing.expect(again != timeline);
    try rig.expectOut("{\"t\":\"unwatch\",\"scope\":\"s_1\"}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"limit\":200}");
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[],\"more\":false}");
    try rig.expectRows(again, "1:keep me");
    try testing.expectEqual(Flag.failed | Flag.first | Flag.last, rig.core.timelineAt(again).?.rows.items[0].flags);
    rig.core.forget(op);
    try rig.expectRows(again, "");
    try testing.expectEqual(0, rig.core.ops.list.items.len);
}

test "unanswered operations go out again with the same id after a reconnect" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    _ = try rig.core.op("run.stop", "{\"run\":\"r_1\"}");
    _ = try rig.core.say(timeline, "hey", "");
    _ = try rig.core.op("ping", "");
    const first = "{\"t\":\"op\",\"id\":\"" ++ prefix ++ "1\",\"name\":\"run.stop\",\"args\":{\"run\":\"r_1\"}}";
    try rig.expectOut(first);
    try rig.drain();
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "3\",\"ok\":true}");
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "3\",\"ok\":false}"); // Answered before.
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "03\",\"ok\":false}");
    try rig.feed("{\"t\":\"done\",\"id\":\"somebody-1\",\"ok\":false}");
    rig.core.closed(0, 0);
    _ = try rig.core.op("late", "{}");
    try rig.core.opened("");
    try rig.drain();
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":10}");
    try rig.expectOut(first);
    try rig.expectOut("{\"t\":\"op\",\"id\":\"" ++ prefix ++ "2\",\"name\":\"say\",\"args\":{\"scope\":\"s_1\",\"text\":\"hey\"}}");
    try rig.expectOut("{\"t\":\"op\",\"id\":\"" ++ prefix ++ "4\",\"name\":\"late\",\"args\":{}}");
    try rig.expectOut("{\"t\":\"watch\",\"scope\":\"s_1\",\"limit\":200}");
    try rig.expectSilence();
    // The host did the work before the connection broke. The page shows the message once.
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_1\",1,{\"n\":1,\"kind\":\"you\",\"len\":3,\"cid\":\"" ++ prefix ++ "2\"},\"hey\"]],\"more\":false}");
    try rig.expectRows(timeline, "1:hey");
}

test "a message that the host accepted and the newest page does not show is further back" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    _ = try rig.core.say(timeline, "old", "");
    try rig.drain();
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "1\",\"ok\":true}");
    try rig.expectRows(timeline, "1:old");
    rig.core.closed(0, 0);
    try rig.core.opened("");
    try rig.drain();
    try rig.feed("{\"t\":\"welcome\",\"v\":1,\"epoch\":\"e1\",\"cursor\":10}");
    try rig.drain();
    try rig.feed("{\"t\":\"page\",\"scope\":\"s_1\",\"items\":[[\"i_9\",1,{\"n\":900,\"kind\":\"note\"},\"new\"]],\"more\":true}");
    try rig.expectRows(timeline, "33:new");
}

test "operations: bad input gives an error and changes nothing" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try testing.expectError(error.Frame, rig.core.op("", "{}"));
    try testing.expectError(error.Frame, rig.core.op("x", "[]"));
    try testing.expectError(error.Frame, rig.core.op("x", "{} {}"));
    try testing.expectError(error.Frame, rig.core.op("x", "{\"a\":\"\xff\"}"));
    try testing.expectError(error.Order, rig.core.say(99, "x", ""));
    try testing.expectError(error.Frame, rig.core.say(timeline, "", ""));
    try testing.expectError(error.Frame, rig.core.say(timeline, "\xff", ""));
    try testing.expectError(error.Frame, rig.core.openTimeline(""));
    try testing.expectError(error.Limit, rig.core.openTimeline(&@as([257]u8, @splat('x'))));
    try rig.expectSilence();
}

test "operations: the oldest answered one makes room, a waiting one never does" {
    var rig: Rig = try .connected(gpa);
    defer rig.deinit();
    for (0..core_module.limits.ops_max) |_| _ = try rig.core.op("x", "");
    try testing.expectError(error.Limit, rig.core.op("x", ""));
    try rig.drain();
    try rig.feed("{\"t\":\"done\",\"id\":\"" ++ prefix ++ "7\",\"ok\":true}");
    _ = try rig.core.op("x", "");
    try testing.expectEqual(null, rig.core.ops.find(7));
    try testing.expectError(error.Limit, rig.core.op("x", ""));
}

test "the first try after a cut is at once, also when the clock starts at zero" {
    var rig: Rig = try .init(gpa);
    defer rig.deinit();
    rig.core.closed(0, 0);
    try testing.expectEqual(1, rig.core.link.retryAt());
}

test "backoff doubles, and a connection that stayed live clears it" {
    var rig: Rig = try .init(gpa);
    defer rig.deinit();
    const half: u32 = 0;
    for ([_]u64{ 0, 125, 250, 500, 1000, 2000, 4000, 4000 }) |wait| {
        rig.core.closed(1000, half);
        try testing.expectEqual(1000 + wait, rig.core.link.retryAt());
    }
    const start = rig.core.link.retryAt();
    try rig.core.opened("");
    try rig.drain();
    try rig.feed(welcome);
    rig.core.closed(start + 500, half); // Live for half a second only.
    try testing.expectEqual(start + 500 + 4000, rig.core.link.retryAt());
    const later = rig.core.link.retryAt();
    try rig.core.opened("");
    try rig.drain();
    try rig.feed(welcome);
    rig.core.closed(later + 60_000, half);
    try testing.expectEqual(later + 60_000, rig.core.link.retryAt());
}

test "heights: estimates, measurements, growth and a new width" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\",\"live\":true}],[\"item\",\"b\",1,{\"scope\":\"s_1\",\"n\":2,\"kind\":\"run\"}]]}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":0,\"s\":\"one\\n\\ntwo\"}");
    const lines = rig.core.timelineAt(timeline).?;
    const guess = lines.rows.items[1].height;
    const key = lines.rows.items[1].key;
    var rev = rig.core.rev;
    rig.core.measured(timeline, key, 100.25);
    try testing.expect(rig.core.rev > rev);
    rev = rig.core.rev;
    rig.core.measured(timeline, key, 100.25);
    for ([_]f32{ -1, std.math.nan(f32), -std.math.inf(f32) }) |bad| rig.core.measured(timeline, key, bad);
    rig.core.measured(timeline, key + 1, 5);
    rig.core.measured(timeline, 0, 5);
    rig.core.measured(999, key, 5);
    try testing.expectEqual(rev, rig.core.rev);
    const top = rig.core.rowY(timeline, 1);
    try testing.expectEqual(top + 100.25, rig.core.rowY(timeline, 2));
    try testing.expectEqual(top + 100.25 + 72, rig.core.rowY(timeline, 3));
    try testing.expectEqual(1, rig.core.rowAtY(timeline, top));
    try testing.expectEqual(1, rig.core.rowAtY(timeline, top + 100));
    try testing.expectEqual(2, rig.core.rowAtY(timeline, top + 100.25));
    try testing.expectEqual(2, rig.core.rowAtY(timeline, 1e30));
    try testing.expectEqual(2, rig.core.rowAtY(timeline, std.math.inf(f64)));
    try testing.expectEqual(0, rig.core.rowAtY(timeline, -5));
    try testing.expectEqual(0, rig.core.rowAtY(timeline, std.math.nan(f64)));
    try testing.expectEqual(0, rig.core.rowAtY(999, 5));
    // One more word fits the line, so the measurement stands. Many more lines add their estimate.
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":8,\"s\":\" words\"}");
    try testing.expectEqual(100.25, lines.rows.items[1].height);
    try testing.expect(lines.rows.items[1].flags & Flag.measured != 0);
    const long: [880]u8 = @splat('w');
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":14,\"s\":\"" ++ long ++ "\"}");
    try testing.expect(lines.rows.items[1].height > 200);
    rig.core.widthChanged(timeline);
    try testing.expect(lines.rows.items[1].flags & Flag.measured == 0);
    try testing.expect(lines.rows.items[1].height > guess);
    rig.core.measured(timeline, key, std.math.inf(f32));
    try testing.expectEqual(core_module.limits.height_max, lines.rows.items[1].height);
}

test "settled rows keep key, version and height while the message goes on" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\",\"live\":true}]]}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":0,\"s\":\"# T\\n\\nabc\\n\\n\"}");
    const lines = rig.core.timelineAt(timeline).?;
    const head = lines.rows.items[0];
    const body = lines.rows.items[1];
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":10,\"s\":\"next\"}");
    try testing.expectEqual(head, lines.rows.items[0]);
    // The second row is not the last one any more. Nothing else about it changed.
    try testing.expectEqual(body.key, lines.rows.items[1].key);
    try testing.expect(body.version != lines.rows.items[1].version);
    try testing.expectEqual(0, lines.rows.items[1].flags & Flag.last);
    const settled = lines.rows.items[1];
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":14,\"s\":\" word\"}");
    try testing.expectEqual(settled, lines.rows.items[1]);
}

test "item reads: text, JSON and spans, and dead handles" {
    var rig, const timeline = try Rig.watching(gpa);
    defer rig.deinit();
    try rig.feed("{\"t\":\"rows\",\"cursor\":11,\"put\":[[\"item\",\"a\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\"}]]}");
    try rig.feed("{\"t\":\"text\",\"item\":\"a\",\"at\":0,\"s\":\"1. a **b**\\n   ```sh\\n   ls *x*\\n     y\\n   ```\\n\"}");
    const lines = rig.core.timelineAt(timeline).?;
    var spans: [8]abi.Span = undefined;
    const first = lines.rows.items[0];
    try testing.expectEqual(2, rig.core.spans(first.item, first.off, first.len, &spans));
    const code = lines.rows.items[1];
    try testing.expectEqual(2, rig.core.spans(code.item, code.off, code.len, &spans));
    try testing.expectEqual(code.off + 3, spans[0].off);
    try testing.expectEqual(0, rig.core.spans(code.item, 10_000, 5, &spans));
    try testing.expect(rig.core.spans(code.item, 0, std.math.maxInt(u32), &spans) > 0);
    try testing.expectEqual(0, rig.core.spans(0, 0, 5, &spans));
    try rig.feed("{\"t\":\"rows\",\"cursor\":12,\"del\":[[\"item\",\"a\"]]}");
    try testing.expectEqual(null, rig.core.items.slotOf(code.item));
    try rig.feed("{\"t\":\"rows\",\"cursor\":13,\"put\":[[\"item\",\"b\",1,{\"scope\":\"s_1\",\"n\":1,\"kind\":\"say\"}]]}");
    try testing.expectEqual(null, rig.core.items.slotOf(code.item)); // Same slot, other item.
}

test "the blob is compacted when most of it is garbage" {
    var rig, _ = try Rig.watching(gpa);
    defer rig.deinit();
    const filler: [60_000]u8 = @splat('x');
    var frame: std.ArrayList(u8) = .empty;
    defer frame.deinit(gpa);
    for (0..100) |i| {
        frame.clearRetainingCapacity();
        try frame.print(gpa, "{{\"t\":\"rows\",\"cursor\":{d},\"put\":[[\"run\",\"a\",{d},{{\"x\":\"{s}\"}}],[\"item\",\"i\",{d},{{\"scope\":\"s_1\",\"n\":1}}]]}}", .{ 11 + i, i + 1, &filler, i + 1 });
        try rig.feed(frame.items);
    }
    try testing.expect(rig.core.blob.bytes.items.len < 4 * core_module.limits.compact_bytes_min);
}

test "timelines are limited, and closing frees the place" {
    var rig: Rig = try .init(gpa);
    defer rig.deinit();
    var scope: [8]u8 = undefined;
    var last: u32 = 0;
    for (0..core_module.limits.watched_max) |i| {
        last = try rig.core.openTimeline(std.fmt.bufPrint(&scope, "s_{d}", .{i}) catch unreachable);
    }
    try testing.expectError(error.Limit, rig.core.openTimeline("one more"));
    rig.core.closeTimeline(last);
    rig.core.closeTimeline(last);
    try testing.expect(last != try rig.core.openTimeline("one more"));
}
