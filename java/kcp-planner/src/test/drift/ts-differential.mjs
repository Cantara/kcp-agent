// Differential fixture for the Java port's signature verifier, produced by the
// TypeScript reference itself (never by hand, never by guessing).
//
// Three modes:
//
//   node ts-differential.mjs normalize
//       stdin:  JSON array of base64 UTF-8 strings
//       stdout: JSON array of base64 UTF-8 strings, each input put through the
//               reference's end-of-file normalization expression. Needs no build
//               and no particular Node version.
//
//   node ts-differential.mjs replay <repo-root> <fixture.json>
//       Re-runs every committed case through the BUILT reference
//       (<repo-root>/dist/verify.js, `verifyResolved`) and prints what it
//       returns today. Needs `npm run build` and a Node with ML-DSA support
//       (>= 24.8).
//
//   node ts-differential.mjs generate <repo-root> <fixture.json>
//       Regenerates the committed fixture and records the reference's own
//       verdict next to every case. Same requirements as `replay`.
//
//       Regeneration is byte-stable: run it twice and the file does not change
//       (other than `generated_with` when the Node version differs). The keys
//       are FIXED test-only constants (an Ed25519 PKCS#8 key and an ML-DSA-65
//       seed, below) and Ed25519 signing is deterministic. ML-DSA signing is
//       randomized and Node exposes no deterministic mode, so an ML-DSA
//       signature already in the fixture is reused whenever it still verifies
//       over the same message under the fixed key; only a message the fixture
//       has no signature for yet gets a fresh one. Delete the fixture first to
//       force all-new ML-DSA signatures.
//
//       The degenerate-key cases search for a forged (R, S=0) signature this
//       Node's `verify()` accepts under each small-order public key (see
//       below). On Node >= 24.19.0 (nodejs/node#64026, "reject small-order
//       EdDSA points during verify", backported to the v24.x LTS line) no such
//       signature exists any more — Node now rejects every one of these
//       fourteen encodings at decode/validation time, before the search's
//       message-dependent arithmetic is even reached — so the search always
//       exhausts there. That is recorded as a fact, not an error: the
//       generator falls back to one fixed candidate and asks the reference
//       what it actually returns, the same as it would for a signature the
//       search did find. The fixture must be regenerated with whatever Node
//       version the consuming test run will replay against (CI's
//       `java-conformance` job pins an exact Node 24 patch via
//       `actions/setup-node`; match it locally with `fnm`/`nvm` before
//       regenerating, or the live replay test will flag the committed fixture
//       as stale even though nothing is actually wrong).
//
// The fixture is consumed by TypeScriptDifferentialTest (same module).

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The reference's end-of-file normalization, exactly as written at both of its
// call sites in src/verify.ts (LEGACY and REGISTRY). TypeScriptDifferentialTest
// asserts src/verify.ts still contains this exact expression twice, so this
// copy cannot silently go stale.
const normalize = (text) => text.replace(/\n*$/, "\n");

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s) => Buffer.from(s, "base64").toString("utf8");

const mode = process.argv[2];

if (mode === "normalize") {
  const inputs = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(inputs.map((i) => b64(normalize(unb64(i))))));
} else if (mode === "replay" || mode === "generate") {
  const repoRoot = process.argv[3];
  const fixturePath = process.argv[4];
  const { verifyResolved } = await import(pathToFileURL(join(repoRoot, "dist", "verify.js")).href);
  const { REGISTRY, findRow, isAlgorithmImplemented } = await import(
    pathToFileURL(join(repoRoot, "dist", "signature-registry.js")).href
  );
  if (!isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
    throw new Error("this Node cannot run the ML-DSA-65-Ed25519 row (needs >= 24.8); refusing to record or replay a partial fixture");
  }

  // Production passes the real self-test predicate, so the fixture does too.
  const runReference = async (text, material) => {
    // The fixture spells an absent member as JSON null (the vectors/verify
    // convention); the reference's ResolvedMaterial spells it as undefined.
    const resolved = Object.fromEntries(Object.entries(material).filter(([, v]) => v !== null));
    const r = await verifyResolved(text, resolved, isAlgorithmImplemented);
    return {
      status: r.status,
      detail: r.detail,
      keyId: r.keyId ?? null,
      algorithm: r.algorithm ?? null,
      quantumSafe: r.quantumSafe ?? null,
      additional: r.additional ? r.additional.map((a) => ({ keyId: a.keyId ?? null, algorithm: a.algorithm ?? null, status: a.status })) : null,
      warnings: r.warnings ?? null,
    };
  };

  if (mode === "replay") {
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    const out = {
      normalization: fixture.normalization.map((n) => b64(normalize(unb64(n.input_b64)))),
      cases: [],
    };
    for (const c of fixture.cases) {
      out.cases.push({ name: c.name, ts: await runReference(unb64(c.text_b64), fixture.materials[c.material]) });
    }
    process.stdout.write(JSON.stringify(out));
  } else {
    writeFileSync(fixturePath, JSON.stringify(await generate(), null, 1) + "\n");
  }

  async function generate() {
    const hybridRow = findRow(REGISTRY, "ML-DSA-65-Ed25519");
    const eddsaRow = findRow(REGISTRY, "EdDSA");
    const ED_SPKI = Buffer.from(eddsaRow.spki_prefix_hex, "hex");
    const HYBRID_SPKI = Buffer.from(hybridRow.spki_prefix_hex, "hex");
    const P = hybridRow.params;

    const mPrime = (message) =>
      Buffer.concat([
        Buffer.from("CompositeAlgorithmSignatures2025", "ascii"),
        Buffer.from(P.label, "ascii"),
        Buffer.from([Buffer.byteLength(P.context, "ascii")]),
        Buffer.from(P.context, "ascii"),
        createHash("sha512").update(message).digest(),
      ]);
    const edKeyObject = (raw) => createPublicKey({ key: Buffer.concat([ED_SPKI, raw]), format: "der", type: "spki" });
    const rawTail = (publicKey, n) => {
      const der = publicKey.export({ format: "der", type: "spki" });
      return der.subarray(der.length - n);
    };

    // Fixed, test-only keys, so that regenerating does not rewrite the whole
    // fixture. They protect nothing and exist nowhere else.
    //   Ed25519:   PKCS#8 DER (RFC 8410) around a fixed 32-byte seed.
    //   ML-DSA-65: PKCS#8 DER in the seed-only form (RFC 9881, `seed [0]`)
    //              around a fixed 32-byte seed; the key pair is derived from it.
    const ED_SEED = createHash("sha256").update("kcp-agent java ts-differential fixture: ed25519").digest();
    const MLDSA_SEED = createHash("sha256").update("kcp-agent java ts-differential fixture: ml-dsa-65").digest();
    const edPrivate = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), ED_SEED]),
      format: "der",
      type: "pkcs8",
    });
    const mldsaPrivate = createPrivateKey({
      key: Buffer.concat([Buffer.from("3034020100300b060960864801650304031204228020", "hex"), MLDSA_SEED]),
      format: "der",
      type: "pkcs8",
    });
    const ed = { privateKey: edPrivate, publicKey: createPublicKey(edPrivate) };
    const mldsa = { privateKey: mldsaPrivate, publicKey: createPublicKey(mldsaPrivate) };
    const edRaw = rawTail(ed.publicKey, 32);
    const mldsaRaw = rawTail(mldsa.publicKey, P.mldsa_public_key_len);
    const mldsaContext = Buffer.from(P.label, "ascii");

    // ML-DSA signatures already in the fixture (see the header: reused when
    // they still verify, because ML-DSA signing is randomized).
    const MLDSA_SIGNATURE_LEN = 3309;
    const previousMldsaSignatures = [];
    if (existsSync(fixturePath)) {
      try {
        const previous = JSON.parse(readFileSync(fixturePath, "utf8"));
        for (const m of Object.values(previous.materials ?? {})) {
          let envelope;
          try {
            envelope = JSON.parse(m.rawSignature);
          } catch {
            continue; // a raw (non-envelope) signature file
          }
          for (const candidate of [envelope, ...(envelope.additional_signatures ?? [])]) {
            if (candidate?.algorithm !== "ML-DSA-65-Ed25519" || typeof candidate.signature !== "string") continue;
            const sig = Buffer.from(candidate.signature, "base64");
            if (sig.length === MLDSA_SIGNATURE_LEN + 64) previousMldsaSignatures.push(sig.subarray(0, MLDSA_SIGNATURE_LEN));
          }
        }
      } catch {
        // An unreadable previous fixture only costs byte-stability, never correctness.
      }
    }
    const mldsaSignaturesByMessage = new Map();
    const signMldsa = (message) => {
      const id = message.toString("base64");
      if (!mldsaSignaturesByMessage.has(id)) {
        const reusable = previousMldsaSignatures.find((sig) => verify(null, mPrime(message), { key: mldsa.publicKey, context: mldsaContext }, sig));
        mldsaSignaturesByMessage.set(id, reusable ?? sign(null, mPrime(message), { key: mldsa.privateKey, context: mldsaContext }));
      }
      return mldsaSignaturesByMessage.get(id);
    };

    const materials = {};
    const cases = [];

    // The ways a signature reaches the verifier. Each returns the resolved
    // material for an Ed25519 key (raw 32 bytes) and a 64-byte Ed25519 signature
    // — for the hybrid, the Ed25519 half signs M' rather than M.
    const profiles = {
      // A raw signature file checked against the key the MANIFEST declares
      // (no pin): the declared-key path, with the manifest's own key id.
      "legacy-raw-declared": {
        edMessage: (m) => m,
        material: (keyRaw, edSig) => ({
          rawSignature: edSig.toString("base64"),
          declaredKey: Buffer.concat([ED_SPKI, keyRaw]).toString("base64"),
          pinnedKey: null,
          manifestKeyId: "declared-key",
          schemeHint: "ed25519",
        }),
      },
      "legacy-raw-pinned": {
        edMessage: (m) => m,
        material: (keyRaw, edSig) => ({
          rawSignature: edSig.toString("base64"),
          declaredKey: null,
          pinnedKey: Buffer.concat([ED_SPKI, keyRaw]).toString("base64"),
          manifestKeyId: null,
          schemeHint: null,
        }),
      },
      "legacy-envelope": {
        edMessage: (m) => m,
        material: (keyRaw, edSig) => ({
          rawSignature: JSON.stringify({
            key_id: "probe-key",
            algorithm: "EdDSA",
            public_key: Buffer.concat([ED_SPKI, keyRaw]).toString("base64"),
            signature: edSig.toString("base64"),
          }),
          declaredKey: null,
          pinnedKey: null,
          manifestKeyId: null,
          schemeHint: "ed25519",
        }),
      },
      "registry-eddsa": {
        edMessage: (m) => m,
        material: (keyRaw, edSig) => ({
          rawSignature: JSON.stringify({
            key_id: "probe-key",
            algorithm: "EdDSA",
            public_key: Buffer.concat([ED_SPKI, keyRaw]).toString("base64"),
            signature: edSig.toString("base64"),
            additional_signatures: [],
          }),
          declaredKey: null,
          pinnedKey: null,
          manifestKeyId: null,
          schemeHint: null,
        }),
      },
      "registry-hybrid": {
        edMessage: (m) => mPrime(m),
        material: (keyRaw, edSig, message) => ({
          rawSignature: JSON.stringify({
            key_id: "probe-key",
            algorithm: "ML-DSA-65-Ed25519",
            public_key: Buffer.concat([HYBRID_SPKI, mldsaRaw, keyRaw]).toString("base64"),
            signature: Buffer.concat([signMldsa(message), edSig]).toString("base64"),
          }),
          declaredKey: null,
          pinnedKey: null,
          manifestKeyId: null,
          schemeHint: null,
        }),
      },
      // "Dual" (RFC-0033 §5.2): a top-level EdDSA signature plus a hybrid in a
      // NON-EMPTY `additional_signatures`. The additional candidate is checked
      // against the same normalized message as the top level, so the reported
      // `additional` status must follow the end-of-file tolerance too. Always
      // under the honest keys: newline cases only, no degenerate-key cases.
      "registry-dual": {
        degenerate: false,
        edMessage: (m) => m,
        material: (keyRaw, edSig, message) => ({
          rawSignature: JSON.stringify({
            key_id: "probe-key",
            algorithm: "EdDSA",
            public_key: Buffer.concat([ED_SPKI, keyRaw]).toString("base64"),
            signature: edSig.toString("base64"),
            additional_signatures: [
              {
                key_id: "probe-hybrid-key",
                algorithm: "ML-DSA-65-Ed25519",
                public_key: Buffer.concat([HYBRID_SPKI, mldsaRaw, edRaw]).toString("base64"),
                signature: Buffer.concat([signMldsa(message), sign(null, mPrime(message), ed.privateKey)]).toString("base64"),
              },
            ],
          }),
          declaredKey: null,
          pinnedKey: null,
          manifestKeyId: null,
          schemeHint: null,
        }),
      },
    };

    const addCase = async (name, group, text, materialId, extra = {}) => {
      cases.push({ name, group, text_b64: b64(text), material: materialId, ...extra, ts: await runReference(text, materials[materialId]) });
    };

    // ── 1. End-of-file normalization ──────────────────────────────────────
    const body = 'kcp_version: "0.6"\nproject: trailing-newline-probe\nversion: 1.0.0\nunits: []';
    const tails = ["", "\n", "\n\n", "\n\n\n", "\n\n\n\n", " ", " \n", " \n\n", "\n ", "\n \n", "\t\n", "\r", "\r\n", "\r\n\r\n", "\n\r\n", "\n\r", "\u0085", "\n\u0085", " ", "\n ", " ", "\n "];
    const signedTails = ["", "\n", "\n\n", " \n", "\r\n"];
    const families = [
      { id: "body", prefix: body, received: tails, signed: signedTails },
      { id: "empty", prefix: "", received: ["", "\n", "\n\n", "\n\n\n", " ", " \n"], signed: ["", "\n"] },
    ];
    const label = (s) => JSON.stringify(s).slice(1, -1) || "none";

    const normalization = [];
    const seen = new Set();
    for (const f of families) {
      for (const t of f.received) {
        const input = f.prefix + t;
        if (seen.has(input)) continue;
        seen.add(input);
        normalization.push({ name: `${f.id}+${label(t)}`, input_b64: b64(input), ts_output_b64: b64(normalize(input)) });
      }
    }
    // Interior newlines and interior blank lines must never be touched.
    for (const input of ["a\n\nb", "a\n\nb\n\n", "\n\na", "\n\na\n\n\n", "a\r\n\r\nb\r\n", "a\n \nb\n\n"]) {
      normalization.push({ name: `interior ${label(input)}`, input_b64: b64(input), ts_output_b64: b64(normalize(input)) });
    }

    for (const [profileName, profile] of Object.entries(profiles)) {
      for (const f of families) {
        for (const s of f.signed) {
          const signedText = f.prefix + s;
          const message = Buffer.from(signedText, "utf8");
          const materialId = `newline/${profileName}/${f.id}/signed+${label(s)}`;
          materials[materialId] = profile.material(edRaw, sign(null, profile.edMessage(message), ed.privateKey), message);
          for (const r of f.received) {
            await addCase(`newline/${profileName}/${f.id}/signed+${label(s)}/received+${label(r)}`, "newline", f.prefix + r, materialId);
          }
        }
      }
    }

    // ── 2. Degenerate / non-canonical Ed25519 public keys ─────────────────
    // The 14 encodings of the 8 small-order points: 7 canonical-or-not base
    // encodings, each with and without the sign bit. For each one the search
    // below finds a manifest text and a signature (S = 0, R a small-order
    // point) that the reference's own Ed25519 primitive accepts.
    const fill = (first, last, mid) => {
      const b = Buffer.alloc(32, mid);
      b[0] = first;
      b[31] = last;
      return b;
    };
    const order8a = Buffer.from("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", "hex");
    const order8b = Buffer.from("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", "hex");
    const withSign = (b) => {
      const c = Buffer.from(b);
      c[31] |= 0x80;
      return c;
    };
    const base = [
      ["y=0", fill(0x00, 0x00, 0x00)],
      ["y=1", fill(0x01, 0x00, 0x00)],
      ["order8-a", order8a],
      ["order8-b", order8b],
      ["y=p-1", fill(0xec, 0x7f, 0xff)],
      ["y=p", fill(0xed, 0x7f, 0xff)],
      ["y=p+1", fill(0xee, 0x7f, 0xff)],
    ];
    const degenerate = base.flatMap(([n, k]) => [
      [n, k],
      [`${n},sign-bit`, withSign(k)],
    ]);
    const smallOrderR = [base[1][1], base[0][1], withSign(base[0][1]), order8a, order8b, withSign(order8a), withSign(order8b), base[4][1]];

    for (const [profileName, profile] of Object.entries(profiles)) {
      if (profile.degenerate === false) continue;
      for (const [keyName, keyRaw] of degenerate) {
        const keyObject = edKeyObject(keyRaw);
        let found;
        for (let i = 0; i < 2000 && !found; i++) {
          const text = `kcp_version: "0.6"\nproject: degenerate-key-probe\nversion: 1.0.${i}\nunits: []\n`;
          const message = Buffer.from(text, "utf8");
          for (const R of smallOrderR) {
            const edSig = Buffer.concat([R, Buffer.alloc(32, 0)]);
            if (verify(null, profile.edMessage(message), keyObject, edSig)) {
              found = { text, message, edSig };
              break;
            }
          }
        }
        // Node >= 24.19.0 (nodejs/node#64026, backported to the v24.x LTS line)
        // rejects every small-order point — key or signature R — at decode/
        // validation time, before the verification equation is ever evaluated.
        // No message or R candidate can make `verify()` return true any more
        // for ANY of these fourteen encodings, so the search above always
        // exhausts on such a Node. That is itself the fact worth recording, not
        // an error: fall back to a fixed, deterministic candidate and let
        // `runReference` report the TRUTH — whatever this Node actually
        // returns for it — exactly like every other case here. Never assume
        // what the reference would say; always ask it.
        if (!found) {
          const text = `kcp_version: "0.6"\nproject: degenerate-key-probe\nversion: 1.0.0\nunits: []\n`;
          found = { text, message: Buffer.from(text, "utf8"), edSig: Buffer.concat([smallOrderR[0], Buffer.alloc(32, 0)]) };
        }
        const materialId = `degenerate/${profileName}/${keyName}`;
        materials[materialId] = profile.material(keyRaw, found.edSig, found.message);
        await addCase(materialId, "degenerate", found.text, materialId, { ed25519_public_key_hex: keyRaw.toString("hex") });
      }
      // Control: the same forged signature shape under an honest key must not verify anywhere.
      const controlText = 'kcp_version: "0.6"\nproject: degenerate-key-probe\nversion: control\nunits: []\n';
      const controlId = `degenerate/${profileName}/control-honest-key`;
      materials[controlId] = profile.material(edRaw, Buffer.concat([base[1][1], Buffer.alloc(32, 0)]), Buffer.from(controlText, "utf8"));
      await addCase(controlId, "degenerate", controlText, controlId, { ed25519_public_key_hex: edRaw.toString("hex") });
    }

    return {
      $comment:
        "GENERATED by java/kcp-planner/src/test/drift/ts-differential.mjs (mode: generate) — do not edit by hand. Every `ts` / `ts_output_b64` value is what the TypeScript reference actually returned, not an expectation someone wrote down.",
      generated_with: { node: process.version },
      normalization,
      materials,
      cases,
    };
  }
} else {
  process.stderr.write("usage: ts-differential.mjs normalize | replay <repo-root> <fixture.json> | generate <repo-root> <fixture.json>\n");
  process.exit(2);
}
