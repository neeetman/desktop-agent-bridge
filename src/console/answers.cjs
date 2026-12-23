// The console's side of answering waiting chats (docs/multi-node-relay.md §11.7): read a chat's
// requests and hand over the owner's answer. The check that counts runs in the app's adapter.
const gate = require("../core/answer-gate.cjs");

function createAnswers({ router, onAnswered = () => {} }) {
  const address = ({ app, threadId, node }) => ({ app, threadId, ...(node ? { node } : {}) });
  const actions = {
    read: (input) => router("/v1/waiting/read", address(input), 45000),
    answer: async (input) => {
      const { requestId, digest, answer } = input;
      let result;
      try { result = await router("/v1/waiting/answer", { ...address(input), requestId, digest, answer }, 60000); }
      catch (error) {
        // No reply is not a refusal: the answer may have arrived.
        if (error.code === "ANSWER_UNKNOWN" || gate.refused(error) || error.cause?.code === "ECONNREFUSED") throw error;
        throw gate.unknown(error);
      }
      onAnswered(input);
      return result;
    },
  };
  return {
    // Errors come back as values: the page decides by code, and a shell passes only a message on.
    call: async (action, input) => {
      if (typeof action !== "string" || !Object.hasOwn(actions, action)) throw Error("Unknown answer action");
      try { return await actions[action](input && typeof input === "object" ? input : {}); }
      catch (error) { return { error: { code: error.code ?? "ERROR", message: error.message } }; }
    },
  };
}
module.exports = { createAnswers };
