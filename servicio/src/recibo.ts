// The service's own signature (contract §4.5). A project verifies a receipt
// offline with the published public keys, so a receipt stays verifiable as proof
// even when this service is down or its database is lost.

import { createLocalJWKSet, exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT, type JWK } from "jose";
import type { CodigoEntidad } from "./manifiesto.ts";

// Limits the transport of the receipt, not the validity of the authorization.
const VIDA_RECIBO_S = 600;

// How long an open acceptance screen can be answered. The link that opens it
// lasts five minutes because it carries the person's address; reading a legal
// text must not run against that same clock (contract §4.3).
export const VIDA_FORMULARIO_S = 24 * 60 * 60;

export const ALGORITMO = "ES256";

export interface DocumentoMostrado {
  tipo: string;
  version: number;
  sha256: string;
}

/** What an acceptance screen was opened with: enough to answer it later. */
export interface DatosFormulario {
  proyecto: string;
  /** Project key that signed the request, so retiring it also closes open screens. */
  kid: string;
  sujeto: string;
  nombre: string | null;
  regreso: string;
  state: string;
  jtiSolicitud: string;
  /** Digest of this browser's CSRF cookie: another browser cannot answer. */
  navegador: string;
  /** The documents as shown. What is recorded can never be another version. */
  documentos: DocumentoMostrado[];
}

export interface Firmante {
  firmarRecibo(datos: DatosRecibo): Promise<string>;
  firmarFormulario(datos: DatosFormulario): Promise<string>;
  /** Throws if the service did not sign it as a form or it is no longer in force. */
  leerFormulario(token: string): Promise<DatosFormulario & { expira: Date }>;
  /** Public keys for GET /.well-known/jwks.json: active key plus retired ones. */
  jwks(): { keys: JWK[] };
}

export interface DatosRecibo {
  proyecto: string;
  sujeto: string;
  jti: string;
  resultado: "aceptada" | "rechazada";
  entidad: { codigo: CodigoEntidad; nit: string };
  documentos: DocumentoMostrado[];
  identidad: string;
  registradaEn: string;
  state: string;
}

/** Keeps only the public members of an EC key, never `d`. */
function publica(jwk: JWK): JWK {
  const { kty, crv, x, y, kid } = jwk;
  return { kty, crv, x, y, kid, alg: ALGORITMO, use: "sig" };
}

export async function crearFirmante(opciones: {
  llavePrivada: JWK;
  llavesRetiradas?: JWK[];
  urlServicio: string;
  /** Clock of the forms, replaced only by the tests. */
  ahora?: () => number;
}): Promise<Firmante> {
  const { llavePrivada, urlServicio, ahora = Date.now } = opciones;
  if (!llavePrivada.kid || !llavePrivada.d) {
    throw new Error("La llave de recibos debe ser privada y traer kid");
  }
  const kid = llavePrivada.kid;
  const llave = await importJWK(llavePrivada, ALGORITMO);
  const publicas = [publica(llavePrivada), ...(opciones.llavesRetiradas ?? []).map(publica)];
  const propias = createLocalJWKSet({ keys: publicas });
  // Receipts are addressed to a project and forms to this service, so neither
  // is ever valid as the other although the same key signs both.
  const audienciaFormulario = `${urlServicio}/aceptar`;

  return {
    firmarRecibo(datos) {
      return new SignJWT({
        resultado: datos.resultado,
        entidad: datos.entidad,
        documentos: datos.documentos,
        identidad: datos.identidad,
        registradaEn: datos.registradaEn,
        state: datos.state,
      })
        .setProtectedHeader({ alg: ALGORITMO, kid, typ: "JWT" })
        .setIssuer(urlServicio)
        .setAudience(datos.proyecto)
        .setSubject(datos.sujeto)
        .setJti(datos.jti)
        .setIssuedAt()
        .setExpirationTime(`${VIDA_RECIBO_S}s`)
        .sign(llave);
    },
    firmarFormulario(datos) {
      return new SignJWT({ formulario: datos })
        .setProtectedHeader({ alg: ALGORITMO, kid, typ: "JWT" })
        .setIssuer(urlServicio)
        .setAudience(audienciaFormulario)
        .setIssuedAt(new Date(ahora()))
        .setExpirationTime(new Date(ahora() + VIDA_FORMULARIO_S * 1000))
        .sign(llave);
    },
    async leerFormulario(token) {
      const { payload } = await jwtVerify(token, propias, {
        algorithms: [ALGORITMO],
        issuer: urlServicio,
        audience: audienciaFormulario,
        currentDate: new Date(ahora()),
        requiredClaims: ["exp", "formulario"],
      });
      // The service wrote these claims itself: its signature is the validation.
      return { ...(payload["formulario"] as DatosFormulario), expira: new Date(payload.exp! * 1000) };
    },
    jwks: () => ({ keys: publicas }),
  };
}

/** Produces a new private JWK for RECIBO_LLAVE_PRIVADA or a project's key pair. */
export async function generarLlave(kid: string): Promise<JWK> {
  const { privateKey } = await generateKeyPair(ALGORITMO, { extractable: true });
  return { ...(await exportJWK(privateKey)), kid, alg: ALGORITMO };
}
