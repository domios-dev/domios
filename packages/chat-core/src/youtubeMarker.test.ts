import assert from "node:assert/strict";
import test from "node:test";
import {
  formatYoutubeTimestamp,
  hasYoutubeMarkers,
  isValidYoutubeVideoId,
  parseYoutubeStartSeconds,
  parseYoutubeUrl,
  splitYoutubeMarkers,
  youtubeEmbedUrl,
  youtubeMarkers,
  youtubeThumbnailUrl,
  youtubeWatchUrl,
} from "./youtubeMarker";

const ID = "dQw4w9WgXcQ";
const ID_2 = "M7lc1UVf-VE";

test("parses valid id, start, and title attributes", () => {
  const markers = youtubeMarkers(
    `Watch <domios type="youtube" id="${ID}" start="123" title="Tom &amp; Jerry &quot;Live&quot;" /> now.`,
  );
  assert.equal(markers.length, 1);
  assert.equal(markers[0].videoId, ID);
  assert.equal(markers[0].startSeconds, 123);
  assert.equal(markers[0].title, 'Tom & Jerry "Live"');

  const zeroStart = youtubeMarkers(`<domios type="youtube" id="${ID}" start="0" />`);
  assert.equal(zeroStart.length, 1);
  assert.equal(zeroStart[0].startSeconds, undefined);
});

test("parses allowlisted YouTube URL forms and timestamps", () => {
  const cases: Array<[string, string, number | undefined]> = [
    [`https://youtu.be/${ID}`, ID, undefined],
    [`https://youtu.be/${ID}?t=83`, ID, 83],
    [`https://youtu.be/${ID}?t=1m23s`, ID, 83],
    [`https://www.youtube.com/watch?v=${ID}`, ID, undefined],
    [`https://www.youtube.com/watch?v=${ID}&t=1h2m3s`, ID, 3723],
    [`https://youtube.com/watch?v=${ID}&start=45`, ID, 45],
    [`https://m.youtube.com/watch?v=${ID}&t=90s`, ID, 90],
    [`https://music.youtube.com/watch?v=${ID}`, ID, undefined],
    [`https://www.youtube.com/shorts/${ID_2}`, ID_2, undefined],
    [`https://www.youtube.com/live/${ID_2}?t=2m`, ID_2, 120],
    [`https://www.youtube-nocookie.com/embed/${ID}?start=60`, ID, 60],
    [`https://youtu.be/${ID}#t=1m5s`, ID, 65],
  ];
  for (const [url, expectedId, expectedStart] of cases) {
    const parsed = parseYoutubeUrl(url);
    assert.deepEqual(parsed, expectedStart ? { videoId: expectedId, startSeconds: expectedStart } : { videoId: expectedId }, url);
    const markers = youtubeMarkers(`<domios type="youtube" url="${url}" />`);
    assert.equal(markers.length, 1, url);
    assert.equal(markers[0].videoId, expectedId, url);
    assert.equal(markers[0].startSeconds, expectedStart, url);
  }

  const ampEscaped = youtubeMarkers(`<domios type="youtube" url="https://www.youtube.com/watch?v=${ID}&amp;t=1m23s" />`);
  assert.equal(ampEscaped.length, 1);
  assert.equal(ampEscaped[0].startSeconds, 83);

  const overrideStart = youtubeMarkers(`<domios type="youtube" url="https://youtu.be/${ID}?t=1m23s" start="10" />`);
  assert.equal(overrideStart.length, 1);
  assert.equal(overrideStart[0].startSeconds, 10);

  const overrideZero = youtubeMarkers(`<domios type="youtube" url="https://youtu.be/${ID}?t=1m23s" start="0" />`);
  assert.equal(overrideZero.length, 1);
  assert.equal(overrideZero[0].startSeconds, undefined);
});

test("rejects malformed, non-YouTube, and XSS inputs safely", () => {
  const invalidTags = [
    '<domios type="youtube" />',
    '<domios type="youtube" id="short" />',
    '<domios type="youtube" id="too_long_12345" />',
    '<domios type="youtube" id="bad/char123" />',
    '<domios type="youtube" id="dQw4w9WgXcQ" start="-5" />',
    '<domios type="youtube" id="dQw4w9WgXcQ" start="86401" />',
    '<domios type="youtube" id="dQw4w9WgXcQ" start="1.5" />',
    '<domios type="youtube" id="dQw4w9WgXcQ" start="1m23s;alert(1)" />',
    '<domios type="youtube" id="dQw4w9WgXcQ" onclick="alert(1)" />',
    '<domios type="youtube" id="dQw4w9WgXcQ" id="dQw4w9WgXcQ" />',
    `<domios type="youtube" id="${ID}" url="https://youtu.be/${ID_2}" />`,
    '<domios type="youtube" url="javascript:alert(1)" />',
    '<domios type="youtube" url="data:text/html,<script>alert(1)</script>" />',
    `<domios type="youtube" url="https://evil.example/watch?v=${ID}" />`,
    `<domios type="youtube" url="https://youtube.com.evil.example/watch?v=${ID}" />`,
    `<domios type="youtube" url="https://notyoutube.com/watch?v=${ID}" />`,
    `<domios type="youtube" url="https://youtu.be/${ID}/extra" />`,
    `<domios type="youtube" url="${`https://user:secret${"@"}youtu.be/${ID}`}" />`,
    `<domios type="youtube" url="https://youtu.be:8443/${ID}" />`,
    `<domios type="youtube" url="https://youtu.be/${ID}?t=99999" />`,
    `<domios type="youtube" url="https://youtu.be/${ID}?t=javascript:1" />`,
    `<domios type="youtube" id="${ID}" title="bad\nline" />`,
  ];
  for (const tag of invalidTags) {
    assert.deepEqual(youtubeMarkers(tag), [], `must reject: ${tag}`);
    assert.equal(hasYoutubeMarkers(tag), false, `hasYoutubeMarkers must reject: ${tag}`);
  }
});

test("keeps markers inside inline code and fenced code blocks inert", () => {
  const text = [
    `Inline \`<domios type="youtube" id="${ID}" />\``,
    "```markdown",
    `<domios type="youtube" url="https://youtu.be/${ID}" />`,
    "```",
    `Real: <domios type="youtube" id="${ID_2}" />`,
  ].join("\n");
  const markers = youtubeMarkers(text);
  assert.equal(markers.length, 1);
  assert.equal(markers[0].videoId, ID_2);
});

test("builds strictly validated nocookie embed, thumbnail, watch URLs and formatted timestamps", () => {
  assert.equal(isValidYoutubeVideoId(ID), true);
  assert.equal(isValidYoutubeVideoId("bad"), false);
  assert.equal(parseYoutubeStartSeconds("0"), 0);
  assert.equal(parseYoutubeStartSeconds("86400"), 86400);
  assert.equal(parseYoutubeStartSeconds("86401"), null);
  assert.equal(parseYoutubeStartSeconds("1m23s"), 83);
  assert.equal(formatYoutubeTimestamp(5), "0:05");
  assert.equal(formatYoutubeTimestamp(83), "1:23");
  assert.equal(formatYoutubeTimestamp(3661), "1:01:01");

  assert.equal(youtubeThumbnailUrl(ID), `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`);
  assert.equal(youtubeEmbedUrl(ID), `https://www.youtube-nocookie.com/embed/${ID}?autoplay=1&rel=0`);
  assert.equal(youtubeEmbedUrl(ID, 83), `https://www.youtube-nocookie.com/embed/${ID}?autoplay=1&rel=0&start=83`);
  assert.equal(youtubeWatchUrl(ID), `https://www.youtube.com/watch?v=${ID}`);
  assert.equal(youtubeWatchUrl(ID, 83), `https://www.youtube.com/watch?v=${ID}&t=83s`);

  assert.throws(() => youtubeEmbedUrl("../evil"));
  assert.throws(() => youtubeThumbnailUrl("too_short"));
  assert.throws(() => youtubeWatchUrl("javascript:x"));
});

test("splits prose and multiple youtube markers cleanly in order", () => {
  const segments = splitYoutubeMarkers(
    `First <domios type="youtube" id="${ID}" /> middle <domios type="youtube" url="https://youtu.be/${ID_2}?t=42" /> end`,
  );
  assert.equal(segments.length, 5);
  assert.deepEqual(segments[0], { kind: "text", value: "First " });
  assert.equal(segments[1].kind, "youtube");
  assert.equal(segments[1].kind === "youtube" ? segments[1].marker.videoId : "", ID);
  assert.deepEqual(segments[2], { kind: "text", value: " middle " });
  assert.equal(segments[3].kind, "youtube");
  assert.equal(segments[3].kind === "youtube" ? segments[3].marker.videoId : "", ID_2);
  assert.equal(segments[3].kind === "youtube" ? segments[3].marker.startSeconds : 0, 42);
  assert.deepEqual(segments[4], { kind: "text", value: " end" });
});
