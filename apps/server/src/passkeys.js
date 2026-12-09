/* Passkeys: sign in with Face ID, a fingerprint or the device's own PIN.

   The phone keeps the private key in its secure chip and never shows it to
   anyone, this server included. The server keeps the public half and checks
   a signature at each sign-in. Nothing to remember, nothing to overhear.

   The app's PIN is still how a passkey gets set up on a new phone (you must
   already be signed in to add one), and the way in when Face ID fails.

   One note for the family: on an iPhone a passkey is kept in iCloud
   Keychain, so it also works on that person's other Apple devices signed in
   to the same Apple ID. It does not reach anyone else's phone. */
import crypto from "crypto";
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} from "@simplewebauthn/server";

const CHALLENGE_COOKIE = "family_pk";
const RP_NAME = "Family Command Centre";

/* The passkey is bound to the site's hostname. Taken from the request,
   so each Railway copy (and localhost) is its own relying party; the
   browser's Origin must agree with the Host the server was reached on. */
function relyingParty(req) {
  let origin;
  try { origin = new URL(String(req.get("origin") || "")); } catch { return null; }
  if (origin.hostname !== req.hostname) return null;
  return { rpID: origin.hostname, origin: origin.origin };
}

const deviceLabel = (ua = "") =>
  /iPhone/i.test(ua) ? "iPhone"
  : /iPad/i.test(ua) ? "iPad"
  : /Android/i.test(ua) ? "Android phone"
  : /Macintosh|Mac OS X/i.test(ua) ? "Mac"
  : /Windows/i.test(ua) ? "Windows PC"
  : "Device";

export function createPasskeys({ prisma, sign, secure, signInAs }) {
  /* The challenge rides in a short-lived signed cookie, so nothing needs to
     be kept on the server between the two steps. */
  const keepChallenge = (res, challenge) => {
    res.cookie(CHALLENGE_COOKIE, `${challenge}.${sign(`pk:${challenge}`)}`, {
      httpOnly: true, secure, sameSite: "strict", maxAge: 5 * 60 * 1000
    });
  };
  const takeChallenge = (req, res) => {
    res.clearCookie(CHALLENGE_COOKIE);
    const raw = String(req.cookies?.[CHALLENGE_COOKIE] || "");
    const cut = raw.lastIndexOf(".");
    if (cut < 1) return null;
    const challenge = raw.slice(0, cut);
    const a = Buffer.from(raw.slice(cut + 1));
    const b = Buffer.from(sign(`pk:${challenge}`));
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? challenge : null;
  };

  /* ---- signing in: open to anyone with a passkey for this site ---------- */
  async function loginOptions(req, res) {
    const rp = relyingParty(req);
    if (!rp) return res.status(400).json({ error: "Passkeys need the app's own address." });
    /* No list of allowed keys: the phone offers whichever passkey it holds
       for this site, so nobody has to pick their name first. */
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "required" });
    keepChallenge(res, options.challenge);
    res.json(options);
  }

  async function loginVerify(req, res) {
    const rp = relyingParty(req);
    const challenge = takeChallenge(req, res);
    const response = req.body?.response;
    if (!rp || !challenge || !response?.id) return res.status(400).json({ error: "That didn't work. Try again." });

    const key = await prisma.passkey.findUnique({ where: { credentialId: String(response.id) } });
    if (!key) return res.status(401).json({ error: "This passkey isn't set up here any more. Sign in with your PIN and add it again." });
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        requireUserVerification: true,
        credential: {
          id: key.credentialId,
          publicKey: new Uint8Array(key.publicKey),
          counter: key.counter,
          transports: key.transports ? key.transports.split(",") : undefined
        }
      });
    } catch (e) {
      console.error("Passkey sign-in failed:", e?.message || e);
      return res.status(401).json({ error: "That didn't work. Try again, or use your PIN." });
    }
    if (!result.verified) return res.status(401).json({ error: "That didn't work. Try again, or use your PIN." });

    await prisma.passkey.update({
      where: { id: key.id },
      data: { counter: result.authenticationInfo.newCounter, lastUsedAt: new Date() }
    });
    signInAs(res, key.memberId);
    res.json({ ok: true, memberId: key.memberId });
  }

  /* ---- adding one: only for the person already signed in ---------------- */
  async function registerOptions(req, res) {
    const rp = relyingParty(req);
    if (!rp) return res.status(400).json({ error: "Passkeys need the app's own address." });
    const me = req.me;
    const existing = await prisma.passkey.findMany({ where: { memberId: me.id } });
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rp.rpID,
      userName: me.name,
      userDisplayName: me.name,
      userID: new TextEncoder().encode(`member-${me.id}`),
      attestationType: "none",
      excludeCredentials: existing.map((k) => ({ id: k.credentialId, transports: k.transports ? k.transports.split(",") : undefined })),
      authenticatorSelection: { residentKey: "required", userVerification: "required", authenticatorAttachment: "platform" }
    });
    keepChallenge(res, options.challenge);
    res.json(options);
  }

  async function registerVerify(req, res) {
    const rp = relyingParty(req);
    const challenge = takeChallenge(req, res);
    const response = req.body?.response;
    if (!rp || !challenge || !response) return res.status(400).json({ error: "That didn't work. Try again." });
    let result;
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        requireUserVerification: true
      });
    } catch (e) {
      console.error("Passkey set-up failed:", e?.message || e);
      return res.status(400).json({ error: "Couldn't set up the passkey. Try again." });
    }
    if (!result.verified) return res.status(400).json({ error: "Couldn't set up the passkey. Try again." });

    const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
    const key = await prisma.passkey.create({
      data: {
        memberId: req.me.id,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey),
        counter: credential.counter,
        transports: (credential.transports || response.response?.transports || []).join(",") || null,
        label: deviceLabel(req.get("user-agent")),
        deviceType: credentialDeviceType,
        backedUp: !!credentialBackedUp
      }
    });
    console.log(JSON.stringify({ event: "passkey.add", member: req.me.name, label: key.label }));
    res.json({ ok: true, id: key.id, label: key.label });
  }

  const shape = (k) => ({ id: k.id, label: k.label, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, synced: k.deviceType === "multiDevice" });

  async function list(req, res) {
    const keys = await prisma.passkey.findMany({ where: { memberId: req.me.id }, orderBy: { createdAt: "asc" } });
    res.json(keys.map(shape));
  }

  /* Your own, or a parent removing a lost phone's key for anyone. */
  async function remove(req, res) {
    const key = await prisma.passkey.findUnique({ where: { id: Number(req.params.id) } });
    if (!key) return res.json({ ok: true });
    if (key.memberId !== req.me.id && req.me.role !== "PARENT") return res.status(403).json({ error: "Not yours to remove." });
    await prisma.passkey.delete({ where: { id: key.id } });
    res.json({ ok: true });
  }

  return { loginOptions, loginVerify, registerOptions, registerVerify, list, remove };
}
