type HashStub = {
  update: () => HashStub;
  digest: () => Uint8Array;
};

function unavailableHash(): HashStub {
  return {
    update: () => unavailableHash(),
    digest: () => {
      throw new Error("Synchronous Node crypto is unavailable in the browser");
    },
  };
}

export function createHash(): HashStub {
  return unavailableHash();
}

export function createHmac(): HashStub {
  return unavailableHash();
}

export function randomUUID(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, (character) => {
    const random = Math.floor(Math.random() * 16);
    const value = character === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}
