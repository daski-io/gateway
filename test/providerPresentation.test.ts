import { describe, expect, it, vi } from "vitest";
import { ProviderPresentations, providerPresentation } from "../src/serviceRegistration/providerPresentation.js";
import { logger } from "../src/util/logger.js";

const FILE_URI = "https://provider.example/.well-known/agent.json";

function chainWith(agentUri: unknown) {
  return { getAgentUri: vi.fn(async () => agentUri as string) };
}

const site = (websiteUrl: string | null) => ({ websiteUrl, logoUrl: null });

describe("provider website and logo from the registration file", () => {
  it("shows only a credential-free HTTPS external_url and image without a fragment", () => {
    expect(providerPresentation({ external_url: "https://bluetgroup.com/", image: "https://bluetgroup.com/images/mark.svg" }))
      .toEqual({ websiteUrl: "https://bluetgroup.com/", logoUrl: "https://bluetgroup.com/images/mark.svg" });
    expect(providerPresentation({ external_url: "https://example.com" })).toEqual(site("https://example.com/"));
    for (const bad of [
      "http://example.com/", "https://user:pass@example.com/", "data:image/svg+xml,<svg/>", "https://example.com/#about",
      "https://example.com/#", "javascript:alert(1)", "ftp://example.com/", "", " https://example.com/",
      "https://exa mple.com/", `https://example.com/${"a".repeat(2_048)}`, "not a url", 42, null,
    ]) {
      expect(providerPresentation({ external_url: bad, image: "https://example.com/logo.png" }), String(bad))
        .toEqual({ websiteUrl: null, logoUrl: "https://example.com/logo.png" });
      expect(providerPresentation({ external_url: "https://example.com/", image: bad }), String(bad))
        .toEqual(site("https://example.com/"));
    }
    for (const file of [null, [], "text", {}]) expect(providerPresentation(file)).toEqual(site(null));
  });
});

describe("ProviderPresentations", () => {
  it("reads the file the identity registry names and answers from memory for an hour", async () => {
    let now = 1_000_000;
    const chain = chainWith(FILE_URI);
    const load = vi.fn(async () => ({ external_url: "https://provider.example/" }));
    const websites = new ProviderPresentations(chain, load, () => now);

    await expect(websites.presentations(["41", "41"])).resolves.toEqual(new Map([["41", site("https://provider.example/")]]));
    expect(chain.getAgentUri).toHaveBeenCalledWith(41n);
    expect(load).toHaveBeenCalledWith(FILE_URI);

    now += 59 * 60_000;
    await websites.presentations(["41"]);
    expect(load).toHaveBeenCalledTimes(1);

    now += 2 * 60_000;
    let release!: () => void;
    const moved = new Promise<void>((resolve) => { release = resolve; });
    load.mockImplementationOnce(async () => {
      await moved;
      return { external_url: "https://moved.example/" };
    });
    // The refresh runs behind the answer already known.
    await expect(websites.presentations(["41"])).resolves.toEqual(new Map([["41", site("https://provider.example/")]]));
    release();
    await vi.waitFor(async () =>
      expect(await websites.presentations(["41"])).toEqual(new Map([["41", site("https://moved.example/")]])));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("reads an inline data: file in place and fetches nothing it cannot", async () => {
    const inline = `data:application/json;base64,${Buffer.from(JSON.stringify({ external_url: "https://inline.example/" })).toString("base64")}`;
    const load = vi.fn();
    const forInline = new ProviderPresentations(chainWith(inline), load);
    await expect(forInline.presentations(["7"])).resolves.toEqual(new Map([["7", site("https://inline.example/")]]));

    for (const uri of ["ipfs://bafy/agent.json", "http://provider.example/agent.json", "", null]) {
      const websites = new ProviderPresentations(chainWith(uri), load);
      await expect(websites.presentations(["7"])).resolves.toEqual(new Map([["7", site(null)]]));
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("keeps the last answer through failed reads for a day, retrying after five minutes", async () => {
    let now = 1_000_000;
    const load = vi.fn(async () => ({ external_url: "https://provider.example/" }));
    const websites = new ProviderPresentations(chainWith(FILE_URI), load, () => now);
    await websites.presentations(["41"]);

    load.mockRejectedValue(new Error("offline"));
    now += 61 * 60_000;
    await websites.presentations(["41"]);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await expect(websites.presentations(["41"])).resolves.toEqual(new Map([["41", site("https://provider.example/")]]));
    // Not tried again within five minutes of the failure.
    now += 4 * 60_000;
    await websites.presentations(["41"]);
    expect(load).toHaveBeenCalledTimes(2);

    now += 24 * 60 * 60_000;
    await expect(websites.presentations(["41"])).resolves.toEqual(new Map([["41", site(null)]]));
  });

  it("never fails a view, and waits only briefly for a provider never read", async () => {
    const failing = new ProviderPresentations({ getAgentUri: vi.fn(async () => { throw new Error("rpc offline"); }) });
    await expect(failing.presentations(["41"])).resolves.toEqual(new Map([["41", site(null)]]));

    let release!: (value: unknown) => void;
    const slow = new ProviderPresentations(
      chainWith(FILE_URI),
      () => new Promise((resolve) => { release = resolve; }),
      Date.now,
      20,
    );
    await expect(slow.presentations(["41"])).resolves.toEqual(new Map([["41", site(null)]]));
    release({ external_url: "https://provider.example/" });
    await vi.waitFor(async () =>
      expect(await slow.presentations(["41"])).toEqual(new Map([["41", site("https://provider.example/")]])));
  });

  it("reads at most two providers at once", async () => {
    let running = 0;
    let most = 0;
    const load = vi.fn(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { external_url: "https://provider.example/" };
    });
    const websites = new ProviderPresentations(chainWith(FILE_URI), load, Date.now, 1_000);
    const answer = await websites.presentations(["1", "2", "3", "4", "5"]);
    expect([...answer.values()]).toEqual(Array(5).fill(site("https://provider.example/")));
    expect(load).toHaveBeenCalledTimes(5);
    expect(most).toBe(2);
  });

  it("waits only before a provider's first attempt, and logs a failing provider once until it recovers", async () => {
    let now = 1_000_000;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      // A host that hangs: every fetch outlasts the view's wait.
      let hang = true;
      const load = vi.fn(() => hang
        ? new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 30))
        : Promise.resolve({ external_url: "https://provider.example/" }));
      const websites = new ProviderPresentations(chainWith(FILE_URI), load, () => now, 10);
      const timed = async () => {
        const started = Date.now();
        await websites.presentations(["41"]);
        return Date.now() - started;
      };
      expect(await timed()).toBeGreaterThanOrEqual(9);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      // Due again after five minutes: read again behind the view, which no longer waits.
      now += 6 * 60_000;
      expect(await timed()).toBeLessThan(9);
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(warn).toHaveBeenCalledTimes(1);
      hang = false;
      now += 6 * 60_000;
      await websites.presentations(["41"]);
      await vi.waitFor(async () =>
        expect(await websites.presentations(["41"])).toEqual(new Map([["41", site("https://provider.example/")]])));
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses an inline file with a duplicated key, as a fetched one is", async () => {
    const twice = `data:application/json,${encodeURIComponent('{"external_url":"https://a.example/","external_url":"https://b.example/"}')}`;
    const websites = new ProviderPresentations(chainWith(twice));
    await expect(websites.presentations(["7"])).resolves.toEqual(new Map([["7", site(null)]]));
  });
});
