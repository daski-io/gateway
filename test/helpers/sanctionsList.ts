import type { SanctionsScreeningList } from "../../src/standardRail/sanctionsList.js";

/** A confirmed OFAC list that names nobody, for tests of the chain evidence
 * itself: their screening then rests on the oracle alone. */
export const clearSanctionsList: SanctionsScreeningList = {
  assertClear: async () => undefined,
  ensureUsable: async () => undefined,
  status: () => ({
    source: "ofac-sdn",
    state: "ready",
    publishDate: "2026-12-18",
    verifiedAt: "2026-12-18T00:00:00.000Z",
    ageSeconds: 0,
    maxAgeSeconds: 604_800,
    addressCount: 1,
  }),
};

/** OFAC's export as a gateway started in a test reads it: one complete
 * document naming one EVM address no test account uses. */
export const ofacFixtureFetch: typeof fetch = async () => new Response([
  "<?xml version=\"1.0\" standalone=\"yes\"?>",
  "<sdnList xmlns=\"https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML\">",
  "<publshInformation><Publish_Date>12/18/2026</Publish_Date><Record_Count>1</Record_Count></publshInformation>",
  "<sdnEntry><uid>1</uid><lastName>TEST FIXTURE</lastName><sdnType>Entity</sdnType><idList><id><uid>2</uid>",
  `<idType>Digital Currency Address - ETH</idType><idNumber>0x${"5d".repeat(20)}</idNumber></id></idList></sdnEntry>`,
  "</sdnList>",
  "",
].join("\n"), { status: 200, headers: { "content-type": "text/xml" } });
