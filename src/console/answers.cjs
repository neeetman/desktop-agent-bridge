// The console's side of answering waiting chats (docs/multi-node-relay.md §11.7): read a chat's
// requests, hand over the owner's answer, and keep the list of passkeys this machine trusts.
// The passkey itself is used in the page; the check that counts runs in the app's adapter.
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const gate = require("../core/answer-gate.cjs");

const PUBLIC = ["id", "name", "rpId", "origins", "credentialId", "publicKey", "alg"];
const publicPart = (entry) => Object.fromEntries(PUBLIC.map((key) => [key, entry[key]]));

function createAnswers({ root, router, confirm, writeJson, onAnswered = () => {}, name = os.hostname(), now = () => Date.now() }) {
  const file = path.join(root, "runtime/approvals/approvers.json"), used = new Map();
  const list = () => gate.loadApprovers(file);
  const save = (approvers) => writeJson(file, { version: 1, approvers });
  const address = ({ app, threadId, node }) => ({ app, threadId, ...(node ? { node } : {}) });
  // The first passkey of this machine is trusted on sight; every later one, this machine's or
  // another's, needs a signature by one registered here.
  async function add(approver, proof, extra) {
    const known = list(), entry = publicPart(gate.checkApprover(approver)), local = known.filter((item) => item.local === true);
    if (known.length || !extra.local) gate.verifyProof(gate.approverStatement(entry), proof, { approvers: local, now: now(), used });
    const same = known.find((item) => item.credentialId === entry.credentialId);
    if (same?.publicKey === entry.publicKey) return { approvers: known };
    if (same) throw gate.fail("BAD_APPROVER", "That passkey is already registered", 409);
    await save([...known, { ...entry, ...extra, addedAt: new Date(now()).toISOString() }]);
    return { approvers: list() };
  }
  const actions = {
    read: (input) => router("/v1/waiting/read", address(input), 45000),
    answer: async (input) => {
      const { requestId, digest, answer, proof } = input;
      let result;
      try { result = await router("/v1/waiting/answer", { ...address(input), requestId, digest, answer, proof }, 60000); }
      catch (error) {
        // No reply is not a refusal: the answer may have arrived.
        if (error.code === "ANSWER_UNKNOWN" || gate.refused(error) || error.cause?.code === "ECONNREFUSED") throw error;
        throw gate.unknown(error);
      }
      onAnswered(input);
      return result;
    },
    approvers: () => ({ machine: name, approvers: list() }),
    enroll: ({ approver, proof }) => add({ ...approver, id: approver?.id ?? randomUUID() }, proof, { local: true }),
    // Asks another machine to trust this machine's passkey; its owner confirms there.
    offer: ({ node }) => {
      const own = list().filter((item) => item.local === true).at(-1);
      if (!own) throw gate.fail("NO_PASSKEY", "Register this machine's Windows Hello first", 400);
      return router("/v1/approvers/offer", { node, approver: publicPart(own) }, 45000);
    },
    accept: async ({ nodeId, credentialId, proof }) => {
      const { offers } = await router("/v1/approvers/offers", {}, 10000);
      const offer = offers.find((item) => item.nodeId === nodeId && item.approver.credentialId === credentialId);
      if (!offer) throw gate.fail("OFFER_GONE", "That offer is no longer there", 404);
      const result = await add(offer.approver, proof, { local: false, nodeId });
      await router("/v1/approvers/settle", { nodeId, credentialId }, 10000);
      return result;
    },
    decline: ({ nodeId, credentialId }) => router("/v1/approvers/settle", { nodeId, credentialId }, 10000),
    remove: async ({ credentialId }) => {
      const entry = list().find((item) => item.credentialId === credentialId);
      if (!entry) return { approvers: list() };
      if (!await confirm("不再信任这把 Windows Hello？", entry.name + "\n移除后，用它确认的批准和跨机器回答都会被这台机器拒绝。")) return { cancelled: true, approvers: list() };
      await save(list().filter((item) => item.credentialId !== credentialId));
      return { approvers: list() };
    },
  };
  return {
    offers: async () => (await router("/v1/approvers/offers", {}, 10000)).offers,
    // Errors come back as values: the page decides by code, and a shell passes only a message on.
    call: async (action, input) => {
      if (typeof action !== "string" || !Object.hasOwn(actions, action)) throw Error("Unknown answer action");
      try { return await actions[action](input && typeof input === "object" ? input : {}); }
      catch (error) { return { error: { code: error.code ?? "ERROR", message: error.message } }; }
    },
  };
}
module.exports = { createAnswers };
