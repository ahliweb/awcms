/**
 * Siklus hidup grant akses terdelegasi — ADR-0090, Gelombang 8 PR 8.2 (#423).
 *
 * Empat operasi, dan ketiga yang mengubah keanggotaan menulis SEMUANYA di
 * transaksi pemanggil:
 *
 *   approve  → baris grant + kode penebusan sekali-pakai
 *   redeem   → identity + tenant user (`principal_kind = 'delegated'`) + role
 *   revoke   → grant mati, keanggotaannya nonaktif, sesinya dicabut
 *   expire   → sama, tanpa aktor manusia
 *
 * ## Mengapa "di transaksi yang sama" bukan detail
 *
 * `setTenantUserStatus` sudah menetapkan bentuknya: penonaktifan yang commit
 * sementara pencabutan sesinya gagal meninggalkan sesi hidup untuk akun yang
 * baru saja diputuskan seseorang untuk ditutup. Di sini taruhannya lebih besar,
 * karena akun itu milik ORGANISASI LAIN.
 *
 * ## Mendarat inert
 *
 * Belum ada rute yang memanggil satu pun fungsi di bawah. Permukaannya PR 8.4.
 * Yang mendarat sekarang adalah bentuknya, gerbangnya, dan skema yang
 * menegakkan keduanya — supaya PR yang menambahkan permukaan tidak juga
 * menambahkan model datanya.
 */
import {
  generateDelegatedAccessCode,
  hashDelegatedAccessCode
} from "../../../lib/auth/delegated-access-code";
import {
  DELEGATED_ACCESS_CODE_TTL_SEC,
  validateDelegatedGrantTtl
} from "../domain/delegated-access";
import { SSO_PLACEHOLDER_DISPLAY_NAME } from "../domain/sso-display-name";
import { materializeMembership } from "./membership-materialization";
import { findPrincipalById } from "./principal-store";
import { revokeAllSessionsForIdentity } from "./session-revocation";

export type ApproveDelegatedAccessInput = {
  partnerTenantId: string;
  roleId: string;
  approvedByTenantUserId: string;
  purpose: string;
  expiresAt: Date;
};

export type ApproveDelegatedAccessResult =
  | {
      ok: true;
      grantId: string;
      /** Diberikan SEKALI. Hanya hash-nya yang tersimpan. */
      accessCode: string;
      codeExpiresAt: Date;
    }
  | { ok: false; code: "TTL_IN_THE_PAST" | "TTL_TOO_LONG" | "NO_ENGAGEMENT" };

/**
 * Pelanggan menyetujui jangkauan seorang partner ke tenantnya sendiri.
 *
 * FK ke `awcms_roles` menolak role dari tenant lain, dan predikat `WHERE
 * EXISTS` di bawah menolak grant tanpa kemitraan hidup — keduanya di basis
 * data, keduanya tak bisa dilewati penulis kedua yang lupa.
 */
export async function approveDelegatedAccess(
  tx: Bun.SQL,
  tenantId: string,
  now: Date,
  input: ApproveDelegatedAccessInput
): Promise<ApproveDelegatedAccessResult> {
  const ttl = validateDelegatedGrantTtl(now, input.expiresAt);
  if (!ttl.ok) {
    return {
      ok: false,
      code:
        ttl.reason === "expires_in_the_past"
          ? "TTL_IN_THE_PAST"
          : "TTL_TOO_LONG"
    };
  }

  const accessCode = generateDelegatedAccessCode();
  const codeExpiresAt = new Date(
    now.getTime() + DELEGATED_ACCESS_CODE_TTL_SEC * 1000
  );

  // `INSERT … SELECT … WHERE EXISTS`, not a SELECT followed by an INSERT.
  //
  // The engagement must exist AT THE MOMENT the grant is written, and a check
  // that precedes the INSERT is a TOCTOU: the customer can sever the
  // partnership between the two statements and still end up with a grant. A
  // predicate inside the same statement cannot be raced — no engagement means
  // ZERO ROWS rather than a wrong row.
  //
  // `sql/120` moved the FK off the engagement and onto the partner REGISTRY, so
  // this predicate is now the only thing enforcing "no grant without a live
  // partnership" — and it is enforced by the database, not by TypeScript.
  const rows = (await tx`
    INSERT INTO awcms_delegated_access_grants
      (tenant_id, partner_tenant_id, role_id, approved_by_tenant_user_id,
       purpose, access_code_hash, expires_at)
    SELECT ${tenantId}, ${input.partnerTenantId}, ${input.roleId},
           ${input.approvedByTenantUserId}, ${input.purpose},
           ${hashDelegatedAccessCode(accessCode)}, ${input.expiresAt}
    WHERE EXISTS (
      SELECT 1 FROM awcms_partner_managed_tenants
      WHERE tenant_id = ${tenantId}
        AND partner_tenant_id = ${input.partnerTenantId}
    )
      -- ADR-0093: and the partner must still be active in the registry. In
      -- the SAME statement for the same reason as the clause above — a
      -- TypeScript check preceding the INSERT is a TOCTOU, and the platform
      -- can suspend a partner between two statements. The registry is
      -- FORCE-RLS and platform-owned, so the read goes through sql/124's
      -- narrow SECURITY DEFINER function; NULL (no registry row) fails the
      -- comparison and the INSERT writes zero rows, which is the fail-closed
      -- direction.
      AND awcms_partner_registry_status(${input.partnerTenantId}) = 'active'
    RETURNING id
  `) as { id: string }[];

  const grantId = rows[0]?.id;
  if (!grantId) return { ok: false, code: "NO_ENGAGEMENT" };

  return {
    ok: true,
    grantId,
    accessCode,
    codeExpiresAt
  };
}

export type RedeemDelegatedAccessResult =
  | { ok: true; grantId: string; tenantUserId: string; roleId: string }
  | { ok: false; code: "CODE_INVALID" | "GRANT_EXPIRED" }
  | {
      ok: false;
      code: "MEMBERSHIP_REFUSED";
      /** `identifier_taken` | `unknown_role` | `system_role` — dari `materializeMembership`. */
      refusal: string;
    };

/**
 * Partner menebus kodenya dan menjadi anggota — sungguhan, bukan aktor jenis
 * baru.
 *
 * `principalId` datang dari kredensial GLOBAL penebus, yang sudah diverifikasi
 * pemanggil. Itulah yang membuat langkah ini tidak membaca apa pun lintas
 * tenant: alamat manusianya diambil dari `awcms_principals` (global, tanpa RLS),
 * bukan dari identitasnya di tenant partner — baris yang tenant target ini tidak
 * akan pernah bisa lihat.
 *
 * Penebusan adalah COMPARE-AND-SWAP. Predikatnya menegaskan ulang hash kode DAN
 * kedaluwarsa grant di dalam statement yang menghapus kodenya, sehingga dua
 * penebusan konkuren tidak bisa dua-duanya menang — bentuk yang sama dengan
 * penebusan token seleksi ADR-0088.
 */
export async function redeemDelegatedAccess(
  tx: Bun.SQL,
  tenantId: string,
  accessCode: string,
  principalId: string,
  now: Date,
  /** Tenant ASAL penebus; kode hanya sah untuk partner yang disetujui. */
  partnerTenantId: string
): Promise<RedeemDelegatedAccessResult> {
  const codeHash = hashDelegatedAccessCode(accessCode);
  // The code lives DELEGATED_ACCESS_CODE_TTL_SEC from approval (`created_at`),
  // independent of the grant's own (longer) expiry.
  const codeIssuedAfter = new Date(
    now.getTime() - DELEGATED_ACCESS_CODE_TTL_SEC * 1000
  );

  const grantRows = (await tx`
    SELECT id, role_id, expires_at, created_at, partner_tenant_id
    FROM awcms_delegated_access_grants
    WHERE tenant_id = ${tenantId}
      AND partner_tenant_id = ${partnerTenantId}
      AND access_code_hash = ${codeHash}
      AND revoked_at IS NULL
      AND created_at > ${codeIssuedAfter}
    FOR UPDATE
  `) as {
    id: string;
    role_id: string;
    expires_at: string;
    created_at: string;
    partner_tenant_id: string;
  }[];

  const grant = grantRows[0];
  if (!grant) return { ok: false, code: "CODE_INVALID" };
  const createdMs = new Date(grant.created_at).getTime();
  if (
    grant.partner_tenant_id !== partnerTenantId ||
    !Number.isFinite(createdMs) ||
    createdMs <= codeIssuedAfter.getTime()
  ) {
    return { ok: false, code: "CODE_INVALID" };
  }

  if (new Date(grant.expires_at).getTime() <= now.getTime()) {
    return { ok: false, code: "GRANT_EXPIRED" };
  }

  // Alamatnya dari baris principal GLOBAL, lewat store yang memiliki tabel itu
  // — `identity:principal-access:check` menuntutnya, dan aturannya benar: yang
  // membatasi siapa boleh membaca tabel tanpa RLS hanyalah daftar itu.
  const principal = await findPrincipalById(tx, principalId);
  if (!principal) return { ok: false, code: "CODE_INVALID" };

  // Penulis keanggotaan KELIMA, dan sengaja bukan yang kelima: profil,
  // identity, tenant user, dan role semuanya lewat `materializeMembership`
  // (ADR-0082) — termasuk penolakan ROLE SISTEM, yang di sini justru penting.
  // Pelanggan memilih role partnernya, dan `owner` tidak boleh menjadi pilihan.
  const membership = await materializeMembership(tx, tenantId, {
    loginIdentifier: principal.emailNormalized,
    // Issue #1908 — NEVER the address. `display_name` is the column the
    // directory screens render and ILIKE-search while the login identifier is
    // masked everywhere else, so naming the profile after the principal's email
    // published a partner's address, in the clear, to every tenant that grants
    // them access (the same leak #1901 closed for SSO JIT).
    //
    // There is no legitimate name to use here today: the global principal row
    // carries no name, and copying the partner-tenant profile's name across the
    // tenant boundary would be a cross-tenant disclosure that no ADR has
    // decided. Until one does, the shared neutral placeholder (the one #1901
    // stores for an SSO user with no usable name) is the fail-closed value; the
    // partner renames themselves through `PATCH /api/v1/auth/profile`.
    displayName: SSO_PLACEHOLDER_DISPLAY_NAME,
    existingPrincipalId: principalId,
    principalKind: "delegated",
    // Alamatnya sudah terbukti dimiliki manusia itu di tenant asalnya, dan
    // penebusan ini menuntut kredensial global yang sama. Tidak ada yang bisa
    // dibuktikan lebih lanjut oleh email konfirmasi kedua.
    emailVerified: true,
    roleIds: [grant.role_id],
    reason: `delegated_access:${grant.id}`,
    // ADR-0090 — the role ends when the ENGAGEMENT does. Without this the grant
    // row carried a date and the thing it granted did not, so `activeRoleGrants`
    // (whose `effective_to IS NULL` branch means "in force forever") kept
    // answering yes long after the partner was supposed to be gone.
    //
    // Both instants come from the pair this function has ALREADY compared four
    // lines above: `now` is the caller's clock and `expires_at` was read on this
    // row, so the `sql/102` CHECK re-checks exactly the assertion that let
    // execution reach here. Re-parsing `expires_at` truncates PostgreSQL's
    // microseconds to JavaScript milliseconds — up to 999µs EARLIER, which is
    // the direction that can only end the grant sooner.
    roleEffectiveFrom: now,
    roleEffectiveTo: new Date(grant.expires_at)
  });

  if (membership.outcome !== "created") {
    return {
      ok: false,
      code: "MEMBERSHIP_REFUSED",
      refusal: membership.outcome
    };
  }

  const tenantUserId = membership.tenantUserId;

  const swapped = (await tx`
    UPDATE awcms_delegated_access_grants
    SET access_code_hash = NULL,
        granted_tenant_user_id = ${tenantUserId},
        redeemed_at = ${now},
        updated_at = ${now}
    WHERE tenant_id = ${tenantId}
      AND id = ${grant.id}
      AND partner_tenant_id = ${partnerTenantId}
      AND access_code_hash = ${codeHash}
      AND revoked_at IS NULL
      AND expires_at > ${now}
      AND created_at > ${codeIssuedAfter}
    RETURNING id
  `) as { id: string }[];

  if (swapped.length === 0) return { ok: false, code: "CODE_INVALID" };

  return {
    ok: true,
    grantId: grant.id,
    tenantUserId,
    roleId: grant.role_id
  };
}

/**
 * Mencabut jangkauan: grantnya mati, keanggotaannya nonaktif, sesinya hilang —
 * satu transaksi, tidak ada urutan yang bisa meninggalkan salah satunya.
 *
 * `actorTenantUserId` NULL berarti kedaluwarsa, bukan keputusan seseorang; CHECK
 * `sql/117` mengizinkan itu dan melarang kebalikannya (aktor tanpa waktu).
 */
export async function revokeDelegatedAccess(
  tx: Bun.SQL,
  tenantId: string,
  grantId: string,
  actorTenantUserId: string | null,
  reason: string | null,
  now: Date
): Promise<{ revoked: boolean }> {
  const rows = (await tx`
    UPDATE awcms_delegated_access_grants
    SET revoked_at = ${now},
        revoked_by_tenant_user_id = ${actorTenantUserId},
        revoke_reason = ${reason},
        updated_at = ${now}
    WHERE tenant_id = ${tenantId}
      AND id = ${grantId}
      AND revoked_at IS NULL
    RETURNING granted_tenant_user_id
  `) as { granted_tenant_user_id: string | null }[];

  if (rows.length === 0) return { revoked: false };

  const tenantUserId = rows[0]!.granted_tenant_user_id;
  // Belum ditebus: tidak ada keanggotaan yang perlu dimatikan, dan kodenya sudah
  // tidak bisa ditebus karena setiap jalur penebusan menuntut `revoked_at IS NULL`.
  if (!tenantUserId) return { revoked: true };

  await deactivateDelegatedMembership(tx, tenantId, tenantUserId, now);
  return { revoked: true };
}

/**
 * Menyapu grant yang lewat tanggalnya. Dipanggil job, bukan request.
 *
 * Kedaluwarsa dievaluasi terhadap JAM, jadi sebuah grant berhenti memberi
 * apa pun pada detik `expires_at` — dan yang menegakkan itu adalah
 * `resolveDelegatedGrantState` di chokepoint, bukan sapuan ini. Sapuan ini
 * PEMBUKUAN: ia mematikan keanggotaannya dan mencabut sesinya, sesudah setiap
 * otorisasi sudah ditolak.
 *
 * ## Kenapa sebuah pemanggilan fungsi, dan bukan tiga statement di sini
 *
 * Job berjalan sebagai `awcms_worker`, yang TIDAK memegang `UPDATE` pada
 * `awcms_tenant_users` maupun apa pun pada `awcms_sessions` — dan tidak boleh
 * memegangnya: kolom yang sama yang menonaktifkan anggota juga bisa
 * MENGAKTIFKANNYA kembali, dan kolom yang mencabut sesi juga bisa
 * mengembalikannya. Keduanya eskalasi, di role yang seluruh maksudnya adalah
 * tidak bisa naik hak.
 *
 * `sql/142` memberi hak itu kepada sebuah FUNGSI `SECURITY DEFINER` sempit
 * (preseden `sql/048`/`sql/119`/`sql/124`): ia menerima id tenant dan ukuran
 * batch dan tidak menerima apa pun lagi, sehingga tidak ada nilai dari
 * pemanggil yang pernah ditulis, dan ketiga statement-nya dijaga sehingga hanya
 * bisa MENGHAPUS akses. Yang tersisa di sini tinggal pemanggilannya.
 *
 * `now` sengaja TIDAK diteruskan: perbandingannya dikerjakan basis data
 * terhadap jamnya sendiri — jam yang sama yang menulis `expires_at` — sama
 * seperti gerbang di chokepoint.
 */
export async function expireDelegatedAccessGrants(
  tx: Bun.SQL,
  tenantId: string,
  limit = 200
): Promise<{ expired: number }> {
  const rows = (await tx`
    SELECT awcms_expire_delegated_access_grants(${tenantId}, ${limit}) AS expired
  `) as { expired: number }[];

  return { expired: Number(rows[0]?.expired ?? 0) };
}

/**
 * Berapa banyak grant yang MENUNGGU disapu — untuk `--dry-run`, dan hanya baca.
 *
 * Jam yang sama dengan sapuannya (`now()` basis data), supaya angka pratinjau
 * dan angka yang sesungguhnya tidak bisa berasal dari dua jam yang berbeda.
 */
export async function countExpiredDelegatedAccessGrants(
  tx: Bun.SQL,
  tenantId: string
): Promise<number> {
  const rows = (await tx`
    SELECT count(*)::int AS backlog
    FROM awcms_delegated_access_grants
    WHERE tenant_id = ${tenantId}
      AND revoked_at IS NULL
      AND expires_at <= now()
  `) as { backlog: number }[];

  return Number(rows[0]?.backlog ?? 0);
}

/**
 * Menonaktifkan keanggotaan terdelegasi dan mencabut sesinya.
 *
 * Sengaja TIDAK memanggil `setTenantUserStatus`: aturan "admin sistem terakhir"
 * dan "tidak boleh menonaktifkan diri sendiri" di sana adalah kontrol untuk
 * ANGGOTA, dan keduanya salah di sini — sebuah keanggotaan terdelegasi tidak
 * boleh bisa memblokir pencabutannya sendiri dengan memegang role sistem.
 */
async function deactivateDelegatedMembership(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date
): Promise<void> {
  const rows = (await tx`
    UPDATE awcms_tenant_users
    SET status = 'inactive', updated_at = ${now}
    WHERE tenant_id = ${tenantId}
      AND id = ${tenantUserId}
      AND principal_kind = 'delegated'
    RETURNING identity_id
  `) as { identity_id: string }[];

  const identityId = rows[0]?.identity_id;
  if (!identityId) return;

  await revokeAllSessionsForIdentity(tx, tenantId, identityId, now);
}

export type DelegatedGrantSummary = {
  id: string;
  partnerTenantId: string;
  roleId: string;
  purpose: string;
  expiresAt: Date;
  redeemedAt: Date | null;
  revokedAt: Date | null;
  grantedTenantUserId: string | null;
};

/**
 * Pandangan pelanggan atas setiap jangkauan ke dalam tenantnya — ADR-0089
 * §"pandangan pelanggan yang otoritatif" — termasuk yang sudah mati.
 *
 * Yang sudah dicabut TETAP ditampilkan, dan itu bukan kelalaian: "siapa yang
 * pernah bisa melihat data kami, dan sampai kapan" adalah pertanyaan yang
 * ditanyakan audit, dan daftar yang hanya memuat yang hidup menjawab pertanyaan
 * yang berbeda. Retensinya diatur deskriptor lifecycle-nya (365 hari), bukan
 * oleh query ini.
 *
 * `access_code_hash` tidak pernah keluar dari fungsi ini. Ia bahkan tidak
 * di-SELECT: sebuah kolom yang tidak diambil tidak bisa bocor lewat serialisasi
 * yang lupa menyaring.
 */
export async function listDelegatedGrants(
  tx: Bun.SQL,
  tenantId: string
): Promise<DelegatedGrantSummary[]> {
  const rows = (await tx`
    SELECT id, partner_tenant_id, role_id, purpose, expires_at,
           redeemed_at, revoked_at, granted_tenant_user_id
    FROM awcms_delegated_access_grants
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at DESC
  `) as {
    id: string;
    partner_tenant_id: string;
    role_id: string;
    purpose: string;
    expires_at: string;
    redeemed_at: string | null;
    revoked_at: string | null;
    granted_tenant_user_id: string | null;
  }[];

  return rows.map((row) => ({
    id: row.id,
    partnerTenantId: row.partner_tenant_id,
    roleId: row.role_id,
    purpose: row.purpose,
    expiresAt: new Date(row.expires_at),
    redeemedAt: row.redeemed_at ? new Date(row.redeemed_at) : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    grantedTenantUserId: row.granted_tenant_user_id
  }));
}
