import type { PolicyArtifact } from "../../src/config/artifact-types.js";
import { PublicError } from "../public-error.service.js";
import { MESSAGES } from "../url-host-validator.service.js";
import { AllowlistEngine } from "./allowlist.engine.js";
import { ProviderEngine, type RuntimeProvider } from "./provider.engine.js";
import { TrackerEngine } from "./tracker.engine.js";

export interface CleanUrlOptions {
  depth?: number;
  maxDepth?: number;
}

const decodeSafe = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isHttpUrl = (value: string): boolean => {
  const trimmed = value.trim();

  if (!/^https?:\/\/[^/\s]/i.test(trimmed)) {
    return false;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const decodeVariants = (value: string): string[] => {
  const variants: string[] = [];
  let current = value;

  for (let index = 0; index < 3; index++) {
    let decoded: string;

    try {
      decoded = decodeURIComponent(current);
    } catch {
      break;
    }

    if (decoded === current) {
      break;
    }

    variants.push(decoded);
    current = decoded;
  }

  return variants;
};

const queryFields = (url: string): string[] => {
  const beforeFragment = url.split("#", 1)[0]!;
  const queryStart = beforeFragment.indexOf("?");
  return queryStart === -1 || queryStart === beforeFragment.length - 1
    ? []
    : beforeFragment.slice(queryStart + 1).split("&");
};

const filterQuery = (
  fields: string[],
  shouldRemove: (key: string, value: string) => boolean
): string[] => fields.filter((raw) => {
  // The sentinel preserves the literal leading '?' of a query field.
  const pair = [...new URLSearchParams(`&${raw}`)][0];
  return !pair || !shouldRemove(...pair);
});

const serialize = (url: URL, fields: string[]): string => {
  const base = url.href.split(/[?#]/, 1)[0]!;
  return `${base}${fields.length ? `?${fields.join("&")}` : ""}${url.hash}`;
};

const isSigned = (params: URLSearchParams): boolean => {
  const names = new Set([...params.keys()].map((key) => key.toLowerCase()));
  return names.has("x-amz-signature") || names.has("x-goog-signature") ||
    (names.has("signature") && names.has("key-pair-id")) ||
    (names.has("signature") && (names.has("awsaccesskeyid") || names.has("googleaccessid"))) ||
    (names.has("sig") && (names.has("sv") || names.has("se")));
};

/**
 * Compiled-engine equivalent of the legacy `cleanUrl` pipeline.
 *
 * Stage order is deliberately identical: wrapper unwrap, provider rules,
 * raw rules, tracker groups, allowlist overlay, fragment cleanup.
 * No engine mutates another engine's data.
 */
export class CleanerOrchestrator {
  private readonly policy: PolicyArtifact;
  private readonly genericUnwrapParameters: Set<string>;

  constructor(
    private readonly trackers: TrackerEngine,
    private readonly allowlist: AllowlistEngine,
    private readonly providers: ProviderEngine,
    policy: PolicyArtifact
  ) {
    this.policy = policy;
    this.genericUnwrapParameters = new Set(
      policy.genericUnwrapParameters.map((parameter) =>
        parameter.toLowerCase()
      )
    );
  }

  private isTrackingKey(
    key: string,
    value: string,
    context: ReturnType<TrackerEngine["prepare"]>
  ): boolean {
    if (this.trackers.matches(key, context)) {
      return true;
    }

    if (this.trackers.matchesPair(key, value, context)) {
      return true;
    }

    if (!key.includes("%")) {
      return false;
    }

    return decodeVariants(key).some(
      (variant) =>
        variant !== key && this.trackers.matches(variant, context)
    );
  }

  private isLynkyTrackingKey(key: string): boolean {
    if (this.trackers.lynky.matches(key)) {
      return true;
    }

    if (!key.includes("%")) {
      return false;
    }

    return decodeVariants(key).some(
      (variant) =>
        variant !== key && this.trackers.lynky.matches(variant)
    );
  }

  private isJunkFragment(fragment: string): boolean {
    if (fragment === "") {
      return true;
    }

    const decoded = decodeSafe(fragment);

    if (
      decoded === "" ||
      decoded === "#" ||
      decoded === "!" ||
      decoded === "/"
    ) {
      return true;
    }

    const tokens = decoded
      .split("&")
      .map((token) => token.trim())
      .filter((token) => token.length > 0);

    if (tokens.length === 0) {
      return true;
    }

    return tokens.every((token) => {
      const key = token.split("=")[0] ?? token;
      return key === "" || this.isLynkyTrackingKey(key);
    });
  }

  private extractWrappedUrl(
    urlString: string,
    url: URL,
    providers: readonly RuntimeProvider[]
  ): string | null {
    for (const provider of providers) {
      if (
        provider.exceptions.some((exception) =>
          exception.test(urlString)
        )
      ) {
        continue;
      }

      for (const redirection of provider.redirections) {
        const match = urlString.match(redirection);
        const captured = match?.[1];

        if (!captured) {
          continue;
        }

        const decoded = decodeSafe(captured);

        if (isHttpUrl(decoded)) {
          return decoded;
        }
      }
    }

    if (!this.policy.genericRedirectUnwrap) {
      return null;
    }

    for (const [key, value] of url.searchParams) {
      if (!this.genericUnwrapParameters.has(key.toLowerCase())) {
        continue;
      }

      if (value && isHttpUrl(value)) {
        return value;
      }
    }

    return null;
  }

  clean(inputUrl: string, options: CleanUrlOptions = {}): string {
    const depth = options.depth ?? 0;
    const maxDepth = options.maxDepth ?? this.policy.maxDepth;

    if (depth > maxDepth) {
      throw new PublicError(
        `Maximum URL cleaning depth of ${maxDepth} exceeded`
      );
    }

    if (typeof inputUrl !== "string") {
      throw new PublicError("URL is required");
    }

    const originalUrlString = inputUrl.trim();

    if (!originalUrlString) {
      throw new PublicError("URL is required");
    }

    if (originalUrlString.includes("\\")) {
      throw new PublicError("Invalid URL");
    }

    let url: URL;

    try {
      url = new URL(originalUrlString);
    } catch {
      throw new PublicError("Invalid URL");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new PublicError("Only HTTP and HTTPS URLs are allowed");
    }

    if (!url.hostname) {
      throw new PublicError("Invalid URL");
    }

    if (isSigned(url.searchParams)) {
      return originalUrlString;
    }

    if (url.hostname.endsWith(".")) {
      url.hostname = url.hostname.slice(0, -1);
    }

    let fields = queryFields(originalUrlString);
    const normalizedUrlString = serialize(url, fields);
    const trackerContext = this.trackers.prepare(
      normalizedUrlString,
      url.hostname
    );
    const matchingProviders = this.providers.match(
      normalizedUrlString,
      url.hostname
    );

    const wrappedUrl = this.extractWrappedUrl(
      normalizedUrlString,
      url,
      matchingProviders
    );

    if (wrappedUrl) {
      if (depth < maxDepth) {
        return this.clean(wrappedUrl, {
          depth: depth + 1,
          maxDepth,
        });
      }

      throw new PublicError(
        `Maximum URL cleaning depth of ${maxDepth} exceeded`
      );
    }

    const allowlist = this.allowlist.forHost(url.hostname);
    const protectAll = this.allowlist.protectsAll(url.hostname);

    /*
     * Provider contract:
     * - a matching provider exception skips all of that provider's rules;
     * - `completeProvider` removes every non-allowlisted key and ignores the
     *   provider's `rules` list;
     * - otherwise exact/prefix/regex rules remove matching keys, then referral
     *   rules run, then raw rules rewrite their target component;
     * - every provider is evaluated in original order, and the allowlist is
     *   checked before every removal path.
     */
    for (const provider of matchingProviders) {
      if (
        provider.exceptions.some((exception) =>
          exception.test(normalizedUrlString)
        )
      ) {
        continue;
      }

      if (provider.artifact.completeProvider) {
        fields = filterQuery(fields, (key) => !protectAll && !allowlist.has(key));
      } else {
        fields = filterQuery(fields, (key, value) =>
          !protectAll && !allowlist.has(key) &&
          (provider.rules.matches(key) || provider.pairRules.matches(key, value))
        );
      }

      fields = filterQuery(fields, (key) =>
        !protectAll && !allowlist.has(key) && provider.referralMarketing.matches(key)
      );

      for (const rawRule of provider.rawRules) {
        // Path rules such as Amazon's /ref= must never consume a fragment
        // or a URL embedded in a retained query parameter.
        if (rawRule.source.startsWith("\\/") || rawRule.source.startsWith("^\\/")) {
          url.pathname = url.pathname.replace(rawRule, "");
          continue;
        }
        const cleaned = serialize(url, fields).replace(rawRule, "");
        try {
          url = new URL(cleaned);
          fields = queryFields(cleaned);
        } catch {
          throw new PublicError(MESSAGES.invalid);
        }
      }
    }

    fields = filterQuery(fields, (key, value) =>
      !protectAll && !allowlist.has(key) && this.isTrackingKey(key, value, trackerContext)
    );

    if (
      this.policy.removeJunkFragments &&
      url.hash !== "" &&
      this.isJunkFragment(url.hash.slice(1))
    ) {
      url.hash = "";
    }

    return serialize(url, fields);
  }
}
