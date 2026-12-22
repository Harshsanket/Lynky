import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/lynky-test";
process.env.ENCRYPTION_KEY = "test-encryption-key-0123456789abcdef";
process.env.PUBLIC_URL = "https://lynky.test";
process.env.FRONTEND_URL = "https://app.lynky.test";
process.env.EXPIRATION_DAYS = "30";

const { cleanUrl } = await import(
  "../service/url-cleaner.service.js"
);
const { prepareUrl } = await import("../service/url.service.js");
const { isValidCode } = await import(
  "../service/shortcode-validator.service.js"
);

test("YouTube provider rules cover both hostnames and retain timestamps", () => {
  for (const host of ["www.youtube.com", "youtu.be"]) {
    assert.equal(
      cleanUrl(`https://${host}/video?kw=ad&pp=tracking&t=12`),
      `https://${host}/video?t=12`
    );
  }
});

test("Amazon referral removal is confined to the path", () => {
  assert.equal(
    cleanUrl("https://www.amazon.com/dp/B123/ref=abc#customerReviews"),
    "https://www.amazon.com/dp/B123#customerReviews"
  );
  assert.equal(
    cleanUrl("https://www.amazon.com/dp/B123/ref=abc?keep=/ref=literal#section/ref=tab"),
    "https://www.amazon.com/dp/B123?keep=/ref=literal#section/ref=tab"
  );
});

test("unwraps known tracking redirectors", () => {
  assert.equal(
    cleanUrl("https://www.google.com/url?q=https://example.com/a"),
    "https://example.com/a"
  );
});

test("does not unwrap navigation or share parameters", () => {
  const facebook =
    "https://www.facebook.com/sharer/sharer.php?u=https://news.example.org/a";
  const googleLogin =
    "https://accounts.google.com/ServiceLogin?continue=https://mail.google.com/mail/";
  const loginNext =
    "https://example.com/login?next=https://example.com/dashboard";

  assert.match(cleanUrl(facebook), /^https:\/\/www\.facebook\.com\//);
  assert.match(
    cleanUrl(googleLogin),
    /^https:\/\/accounts\.google\.com\//
  );
  assert.match(
    cleanUrl(loginNext),
    /^https:\/\/example\.com\/login/
  );
});

test("rejects a wrapped own-origin URL after provider unwrapping", () => {
  assert.throws(
    () =>
      prepareUrl(
        "https://www.google.com/url?q=https://lynky.test/abcd"
      ),
    /Lynky's own link/
  );
});

test("does not unwrap generic url parameters on arbitrary hosts", () => {
  assert.equal(
    cleanUrl(
      "https://example.com/go?url=https://evil.example/phish"
    ),
    "https://example.com/go?url=https://evil.example/phish"
  );
});

test("keeps repeated parameters with different values", () => {
  assert.equal(
    cleanUrl("https://shop.example.com/search?tag=red&tag=blue"),
    "https://shop.example.com/search?tag=red&tag=blue"
  );
});

test("keeps identical repeated parameters", () => {
  assert.equal(
    cleanUrl("https://shop.example.com/search?a=1&a=1"),
    "https://shop.example.com/search?a=1&a=1"
  );
});

test("preserves the original encoding and order of retained fields", () => {
  assert.equal(
    cleanUrl("https://example.com/?a=x%20y&utm_source=x&a=x+y&bare&a=%2f&empty=&a=it's"),
    "https://example.com/?a=x%20y&a=x+y&bare&a=%2f&empty=&a=it's"
  );
});

test("preserves recognized signed URLs and still validates their destinations", () => {
  for (const signed of [
    "https://example.com:443/./object?X-Amz-Signature=abc&utm_source=x&a=%2f",
    "https://example.com/object?X-Goog-Signature=abc&utm_source=x",
    "https://example.com/object?sv=2024-08-04&sig=a%2Bb&ref=keep",
    "https://example.com/object?Signature=abc&Key-Pair-Id=fixture&utm_source=x",
  ]) {
    assert.equal(prepareUrl(signed).cleanedUrl, signed);
  }
  assert.throws(() => prepareUrl("https://127.0.0.1/?X-Amz-Signature=abc"));
  assert.throws(() => prepareUrl("https://lynky.test/?X-Amz-Signature=abc"));
});

test("removes referral parameters but keeps allowlisted affiliate tags", () => {
  const google = cleanUrl(
    "https://www.google.com/search?q=lynky&referrer=spam&utm_source=news"
  );

  assert.equal(google, "https://www.google.com/search?q=lynky");

  const amazon = cleanUrl(
    "https://www.amazon.in/dp/B0FQFW4MVJ?tag=affiliate-21&ascsubtag=tracking&ref=sr_1_3"
  );

  assert.match(amazon, /[?&]tag=affiliate-21(?:&|$)/);
  assert.doesNotMatch(amazon, /ascsubtag|ref=/);
});

test("validates short codes before database lookup", () => {
  assert.equal(isValidCode("abcd"), true);
  assert.equal(isValidCode("ab"), true);
  assert.equal(isValidCode("a".repeat(64)), true);
  assert.equal(isValidCode("a".repeat(65)), false);
  assert.equal(isValidCode("abc!"), false);
});

test("applies external generic, host-scoped, and pair rules", () => {
  assert.equal(
    cleanUrl("https://example.com/?24sata_ref=x&keep=1"),
    "https://example.com/?keep=1"
  );
  assert.equal(
    cleanUrl(
      "https://flugladen.de/checkout/metalanding?subch=1&keep=2"
    ),
    "https://flugladen.de/checkout/metalanding?keep=2"
  );
  assert.equal(
    cleanUrl("https://1800contacts.com/?partnerid=abc&keep=1"),
    "https://1800contacts.com/?keep=1"
  );
  assert.equal(
    cleanUrl("https://1800contacts.com/?other=abc&keep=1"),
    "https://1800contacts.com/?other=abc&keep=1"
  );
});

test("upstream allowlist exceptions win over generic removal", () => {
  assert.equal(
    cleanUrl("https://eneba.com/?utm_source=x&keep=1"),
    "https://eneba.com/?utm_source=x&keep=1"
  );
  assert.equal(
    cleanUrl("https://www.eneba.com/?utm_source=x&keep=1"),
    "https://www.eneba.com/?utm_source=x&keep=1"
  );
  assert.equal(
    cleanUrl("https://example.com/?utm_source=x&keep=1"),
    "https://example.com/?keep=1"
  );
});

test("cleaning an already-cleaned URL is a no-op", () => {
  for (const input of [
    "https://example.com/?24sata_ref=x&utm_source=y&keep=1",
    "https://flugladen.de/checkout/metalanding?subch=1&keep=2",
    "https://1800contacts.com/?partnerid=abc&keep=1",
  ]) {
    const once = cleanUrl(input);

    assert.equal(cleanUrl(once), once);
  }
});

test("fail-safe converted exceptions preserve params on the whole host", () => {
  assert.equal(
    cleanUrl(
      "https://shopify.com/authentication/?analytics_trace_id=abc&keep=1"
    ),
    "https://shopify.com/authentication/?analytics_trace_id=abc&keep=1"
  );
  assert.equal(
    cleanUrl(
      "https://example.com/?analytics_trace_id=abc&keep=1"
    ),
    "https://example.com/?keep=1"
  );
});
