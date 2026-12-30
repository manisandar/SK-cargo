// Supabase Edge Function: manage-staff
// Deploy with: supabase functions deploy manage-staff --no-verify-jwt
// Handles Staff & Admin account lifecycle securely on the server using SUPABASE_SERVICE_ROLE_KEY.
//
// Permission Rules (Stage 1 Hardened):
// - Owner identity is strictly `is_owner === true` (immutable in DB; zero email fallback).
// - ONLY System Owner can create, promote, edit, deactivate, or delete Administrator accounts.
// - Non-owner Administrators can create, edit, deactivate, and delete Staff accounts ONLY
//   (plus edit their own display name, username, email, or password).
// - Minimum password length: 8 characters.
// - Auth + staff_users updates pre-validate uniqueness and roll back Auth changes on DB failure.
// - CORS restricted to approved application origins.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://sk-cargo.aquilmax.workers.dev',
];

const MIN_PASSWORD_LENGTH = 8;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;
  const envOrigins = (Deno.env.get('ALLOWED_ORIGINS') || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const allowList = new Set([...DEFAULT_ALLOWED_ORIGINS, ...envOrigins]);
  if (allowList.has(origin)) return true;

  // Allow local Vite dev origins during development
  try {
    const u = new URL(origin);
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && (u.protocol === 'http:' || u.protocol === 'https:')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin');
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
  if (origin && isOriginAllowed(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(req: Request, body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...getCorsHeaders(req), 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  const origin = req.headers.get('Origin');
  if (origin && !isOriginAllowed(origin)) {
    return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json', Vary: 'Origin' },
    });
  }

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(req) });
  }

  if (req.method !== 'POST') {
    return jsonResponse(req, { error: 'Method not allowed' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse(req, { error: 'Server configuration error' }, 500);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonResponse(req, { error: 'Unauthorized: Missing token' }, 401);
    }

    const token = authHeader.replace('Bearer ', '').trim();
    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // 1. Verify caller identity from live Auth JWT
    const { data: userData, error: userErr } = await adminClient.auth.getUser(token);
    if (userErr || !userData?.user) {
      return jsonResponse(req, { error: 'Unauthorized: Invalid session' }, 401);
    }

    // 2. Verify caller is an active Administrator in staff_users
    const { data: actor, error: actorErr } = await adminClient
      .from('staff_users')
      .select('id, email, role, is_owner, is_active')
      .eq('id', userData.user.id)
      .single();

    if (actorErr || !actor || !actor.is_active || actor.role !== 'admin') {
      return jsonResponse(req, { error: 'Permission denied: Administrator access required.' }, 403);
    }

    // Strict immutable DB flag check — no mutable email fallback
    const actorIsOwner = actor.is_owner === true;
    const payload = await req.json();
    const action = payload?.action as 'create' | 'update' | 'delete';

    // ------------------------------------------------------------------------
    // ACTION: CREATE STAFF ACCOUNT
    // ------------------------------------------------------------------------
    if (action === 'create') {
      const email = String(payload.email || '').trim().toLowerCase();
      const name = String(payload.name || '').trim();
      const role = payload.role === 'admin' ? 'admin' : 'staff';
      const password = String(payload.password || '').trim();
      const username = (String(payload.username || '').trim() || email.split('@')[0]).toLowerCase();

      if (!email || !EMAIL_REGEX.test(email)) {
        return jsonResponse(req, { error: 'Please provide a valid email address.' }, 400);
      }
      if (!name) {
        return jsonResponse(req, { error: 'Display Name is required.' }, 400);
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        return jsonResponse(
          req,
          { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` },
          400
        );
      }

      // Only the System Owner can create Administrator accounts
      if (role === 'admin' && !actorIsOwner) {
        return jsonResponse(
          req,
          { error: 'Permission denied: Only the System Owner can create Administrator accounts.' },
          403
        );
      }

      // Pre-validate email/username uniqueness before creating Auth user
      const { data: existingMatch } = await adminClient
        .from('staff_users')
        .select('id, email, username')
        .or(`email.eq.${email},username.eq.${username}`)
        .limit(1);

      if (existingMatch && existingMatch.length > 0) {
        return jsonResponse(
          req,
          { error: 'An account with this email or username already exists.' },
          409
        );
      }

      const { data: createdAuth, error: createAuthErr } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { name, role },
      });

      if (createAuthErr || !createdAuth.user) {
        return jsonResponse(
          req,
          { error: createAuthErr?.message || 'Failed to create auth account.' },
          400
        );
      }

      // Newly created accounts can NEVER be assigned is_owner = true
      const { data: inserted, error: insertErr } = await adminClient
        .from('staff_users')
        .insert({
          id: createdAuth.user.id,
          email,
          username,
          name,
          role,
          is_owner: false,
          is_active: true,
        })
        .select('id, email, username, name, role, is_owner, is_active, created_at')
        .single();

      if (insertErr) {
        await adminClient.auth.admin.deleteUser(createdAuth.user.id);
        return jsonResponse(req, { error: 'Failed to save staff profile.' }, 400);
      }

      return jsonResponse(req, { user: inserted }, 200);
    }

    // ------------------------------------------------------------------------
    // ACTION: UPDATE STAFF ACCOUNT
    // ------------------------------------------------------------------------
    if (action === 'update') {
      const targetId = String(payload.id || '').trim();
      if (!targetId) return jsonResponse(req, { error: 'Missing staff id.' }, 400);

      const { data: target, error: targetErr } = await adminClient
        .from('staff_users')
        .select('id, email, username, name, role, is_owner, is_active')
        .eq('id', targetId)
        .single();

      if (targetErr || !target) {
        return jsonResponse(req, { error: 'Staff user not found.' }, 404);
      }

      const targetIsOwner = target.is_owner === true;
      const isSelf = target.id === actor.id;

      // 1. System Owner Immunity
      if (targetIsOwner) {
        if (!actorIsOwner) {
          return jsonResponse(
            req,
            { error: 'Permission denied: Only the System Owner can modify the System Owner account.' },
            403
          );
        }
        if (payload.role && payload.role !== 'admin') {
          return jsonResponse(req, { error: 'Permission denied: The System Owner cannot be demoted.' }, 403);
        }
        if (payload.is_active === false) {
          return jsonResponse(req, { error: 'Permission denied: The System Owner cannot be deactivated.' }, 403);
        }
      }

      // 2. Non-owner Admins: manage Staff ONLY (or own basic profile, never role/is_active)
      if (!actorIsOwner) {
        if (target.role === 'admin' && !isSelf) {
          return jsonResponse(
            req,
            { error: 'Permission denied: Only the System Owner can modify Administrator accounts.' },
            403
          );
        }
        if (payload.role && payload.role !== target.role) {
          return jsonResponse(
            req,
            { error: 'Permission denied: Only the System Owner can change Administrator roles.' },
            403
          );
        }
        if (isSelf && typeof payload.is_active === 'boolean' && payload.is_active !== target.is_active) {
          return jsonResponse(
            req,
            { error: 'Permission denied: You cannot deactivate your own Administrator account.' },
            403
          );
        }
      }

      // 3. Last Active Admin Guard
      if (target.role === 'admin' && (payload.role === 'staff' || payload.is_active === false)) {
        const { count } = await adminClient
          .from('staff_users')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'admin')
          .eq('is_active', true)
          .neq('id', targetId);
        if ((count ?? 0) === 0) {
          return jsonResponse(
            req,
            { error: 'Action blocked: The system must have at least one active Administrator.' },
            400
          );
        }
      }

      // 4. Pre-validate inputs before touching Supabase Auth
      const nextEmail = payload.email ? String(payload.email).trim().toLowerCase() : undefined;
      const nextUsername = payload.username ? String(payload.username).trim().toLowerCase() : undefined;
      const nextName = payload.name !== undefined ? String(payload.name).trim() : undefined;
      const nextPassword = payload.password ? String(payload.password).trim() : undefined;
      const nextRole = payload.role === 'admin' || payload.role === 'staff' ? payload.role : undefined;
      const nextIsActive = typeof payload.is_active === 'boolean' ? payload.is_active : undefined;

      if (nextEmail !== undefined && !EMAIL_REGEX.test(nextEmail)) {
        return jsonResponse(req, { error: 'Please provide a valid email address.' }, 400);
      }
      if (nextName !== undefined && !nextName) {
        return jsonResponse(req, { error: 'Display Name cannot be empty.' }, 400);
      }
      if (nextPassword !== undefined && nextPassword.length > 0 && nextPassword.length < MIN_PASSWORD_LENGTH) {
        return jsonResponse(
          req,
          { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` },
          400
        );
      }

      if (nextEmail && nextEmail !== target.email) {
        const { data: dupEmail } = await adminClient
          .from('staff_users')
          .select('id')
          .eq('email', nextEmail)
          .neq('id', targetId)
          .limit(1);
        if (dupEmail && dupEmail.length > 0) {
          return jsonResponse(req, { error: 'Another staff account already uses this email.' }, 409);
        }
      }

      if (nextUsername && nextUsername !== target.username) {
        const { data: dupUser } = await adminClient
          .from('staff_users')
          .select('id')
          .eq('username', nextUsername)
          .neq('id', targetId)
          .limit(1);
        if (dupUser && dupUser.length > 0) {
          return jsonResponse(req, { error: 'Another staff account already uses this username.' }, 409);
        }
      }

      // 5. Build DB & Auth updates — apply DB FIRST so any Auth failure rolls back DB cleanly
      //    (prevents irreversible password changes when a DB profile update fails).
      const authUpdates: Record<string, unknown> = {};
      if (nextEmail && nextEmail !== target.email) {
        authUpdates.email = nextEmail;
        authUpdates.email_confirm = true;
      }
      if (nextPassword && nextPassword.length > 0) {
        authUpdates.password = nextPassword;
      }
      if (nextIsActive !== undefined && nextIsActive !== target.is_active) {
        authUpdates.ban_duration = nextIsActive ? 'none' : '876000h';
      }

      const dbUpdates: Record<string, unknown> = {};
      const dbRollback: Record<string, unknown> = {};
      if (nextEmail && nextEmail !== target.email) {
        dbUpdates.email = nextEmail;
        dbRollback.email = target.email;
      }
      if (nextUsername && nextUsername !== target.username) {
        dbUpdates.username = nextUsername;
        dbRollback.username = target.username;
      }
      if (nextName && nextName !== target.name) {
        dbUpdates.name = nextName;
        dbRollback.name = target.name;
      }
      if (nextRole && nextRole !== target.role) {
        dbUpdates.role = nextRole;
        dbRollback.role = target.role;
      }
      if (nextIsActive !== undefined && nextIsActive !== target.is_active) {
        dbUpdates.is_active = nextIsActive;
        dbRollback.is_active = target.is_active;
      }

      let updatedUser = target;
      if (Object.keys(dbUpdates).length > 0) {
        const { data: updated, error: updErr } = await adminClient
          .from('staff_users')
          .update(dbUpdates)
          .eq('id', targetId)
          .select('id, email, username, name, role, is_owner, is_active, created_at')
          .single();

        if (updErr || !updated) {
          return jsonResponse(req, { error: 'Failed to update staff profile.' }, 400);
        }
        updatedUser = updated;
      }

      if (Object.keys(authUpdates).length > 0) {
        const { error: authUpdErr } = await adminClient.auth.admin.updateUserById(targetId, authUpdates);
        if (authUpdErr) {
          // Roll back DB profile to exact previous values so Auth & staff_users never diverge
          if (Object.keys(dbRollback).length > 0) {
            await adminClient.from('staff_users').update(dbRollback).eq('id', targetId);
          }
          return jsonResponse(req, { error: authUpdErr.message }, 400);
        }
      }

      return jsonResponse(req, { user: updatedUser }, 200);
    }

    // ------------------------------------------------------------------------
    // ACTION: DELETE STAFF ACCOUNT
    // ------------------------------------------------------------------------
    if (action === 'delete') {
      const targetId = String(payload.id || '').trim();
      if (!targetId) return jsonResponse(req, { error: 'Missing staff id.' }, 400);
      if (targetId === actor.id) {
        return jsonResponse(req, { error: 'Cannot delete your own currently logged-in account.' }, 400);
      }

      const { data: target, error: targetErr } = await adminClient
        .from('staff_users')
        .select('id, email, name, role, is_owner, is_active')
        .eq('id', targetId)
        .single();

      if (targetErr || !target) {
        return jsonResponse(req, { error: 'Staff user not found.' }, 404);
      }

      const targetIsOwner = target.is_owner === true;
      if (targetIsOwner) {
        return jsonResponse(req, { error: 'Permission denied: The System Owner account cannot be deleted.' }, 403);
      }
      if (target.role === 'admin' && !actorIsOwner) {
        return jsonResponse(
          req,
          { error: 'Permission denied: Only the System Owner can delete Administrator accounts.' },
          403
        );
      }

      const { count } = await adminClient
        .from('staff_users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'admin')
        .eq('is_active', true)
        .neq('id', targetId);
      if ((count ?? 0) === 0) {
        return jsonResponse(
          req,
          { error: 'Action blocked: Cannot delete the last remaining active Administrator.' },
          400
        );
      }

      const { error: delAuthErr } = await adminClient.auth.admin.deleteUser(targetId);
      if (delAuthErr) {
        return jsonResponse(req, { error: delAuthErr.message }, 400);
      }

      // Audit row (the account is gone, so the row keeps its name). A failed log never undoes the delete.
      const roleName = target.role === 'admin' ? 'admin' : 'staff';
      const label = target.name || target.email || targetId;
      const { error: logErr } = await adminClient.from('status_history').insert({
        entity_type: 'staff',
        entity_id: targetId,
        from_status: null,
        to_status: 'deleted',
        note: `Deleted ${roleName} account ${label}${target.email ? ` (${target.email})` : ''}`,
        entity_label: label,
        changed_by: actor.id,
      });
      if (logErr) console.error('Staff delete audit row failed:', logErr.message);

      return jsonResponse(req, { deleted: true }, 200);
    }

    return jsonResponse(req, { error: 'Invalid action.' }, 400);
  } catch {
    return jsonResponse(req, { error: 'Unexpected server error.' }, 500);
  }
});
