// Supabase Edge Function: manage-staff
// Deploy with: supabase functions deploy manage-staff
// Handles Admin/Owner staff account creation, password updates, deactivation & deletion
// securely inside Supabase using the automatic SUPABASE_SERVICE_ROLE_KEY environment variable.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const OWNER_EMAIL = 'yethiha@skcargo.com';

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ error: 'Server configuration error' }, 500);
    }

    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonResponse({ error: 'Unauthorized: Missing token' }, 401);
    }

    const token = authHeader.replace('Bearer ', '').trim();
    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    // 1. Verify caller identity from JWT
    const { data: userData, error: userErr } = await adminClient.auth.getUser(token);
    if (userErr || !userData?.user) {
      return jsonResponse({ error: 'Unauthorized: Invalid session' }, 401);
    }

    // 2. Verify caller is an active Administrator in staff_users
    const { data: actor, error: actorErr } = await adminClient
      .from('staff_users')
      .select('id, email, role, is_owner, is_active')
      .eq('id', userData.user.id)
      .single();

    if (actorErr || !actor || !actor.is_active || actor.role !== 'admin') {
      return jsonResponse({ error: 'Permission denied: Administrator access required.' }, 403);
    }

    const actorIsOwner = Boolean(actor.is_owner || actor.email?.toLowerCase() === OWNER_EMAIL);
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

      if (!email || !name) {
        return jsonResponse({ error: 'Email and Display Name are required.' }, 400);
      }
      if (password.length < 6) {
        return jsonResponse({ error: 'Password must be at least 6 characters.' }, 400);
      }

      const { data: createdAuth, error: createAuthErr } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { name, role },
      });

      if (createAuthErr || !createdAuth.user) {
        return jsonResponse({ error: createAuthErr?.message || 'Failed to create auth user.' }, 400);
      }

      const isOwner = email === OWNER_EMAIL;
      const { data: inserted, error: insertErr } = await adminClient
        .from('staff_users')
        .insert({
          id: createdAuth.user.id,
          email,
          username,
          name,
          role: isOwner ? 'admin' : role,
          is_owner: isOwner,
          is_active: true,
        })
        .select('id, email, username, name, role, is_owner, is_active, created_at')
        .single();

      if (insertErr) {
        await adminClient.auth.admin.deleteUser(createdAuth.user.id);
        return jsonResponse({ error: insertErr.message }, 400);
      }

      return jsonResponse({ user: inserted }, 200);
    }

    // ------------------------------------------------------------------------
    // ACTION: UPDATE STAFF ACCOUNT
    // ------------------------------------------------------------------------
    if (action === 'update') {
      const targetId = String(payload.id || '').trim();
      if (!targetId) return jsonResponse({ error: 'Missing staff id' }, 400);

      const { data: target, error: targetErr } = await adminClient
        .from('staff_users')
        .select('id, email, username, name, role, is_owner, is_active')
        .eq('id', targetId)
        .single();

      if (targetErr || !target) {
        return jsonResponse({ error: 'Staff user not found.' }, 404);
      }

      const targetIsOwner = Boolean(target.is_owner || target.email?.toLowerCase() === OWNER_EMAIL);

      // Owner Immunity
      if (targetIsOwner) {
        if (!actorIsOwner) {
          return jsonResponse({ error: 'Permission denied: Non-owner administrators cannot modify the System Owner account.' }, 403);
        }
        if (payload.role && payload.role !== 'admin') {
          return jsonResponse({ error: 'Permission denied: The System Owner cannot be demoted.' }, 403);
        }
        if (payload.is_active === false) {
          return jsonResponse({ error: 'Permission denied: The System Owner account cannot be deactivated.' }, 403);
        }
      }

      // Peer Admin Protection
      if (target.role === 'admin' && !actorIsOwner) {
        if (payload.role === 'staff') {
          return jsonResponse({ error: 'Permission denied: Only the System Owner can demote an Administrator.' }, 403);
        }
        if (payload.is_active === false) {
          return jsonResponse({ error: 'Permission denied: Only the System Owner can deactivate an Administrator.' }, 403);
        }
      }

      // Last Active Admin Guard
      if (target.role === 'admin' && (payload.role === 'staff' || payload.is_active === false)) {
        const { count } = await adminClient
          .from('staff_users')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'admin')
          .eq('is_active', true)
          .neq('id', targetId);
        if ((count ?? 0) === 0) {
          return jsonResponse({ error: 'Action blocked: The system must have at least one active Administrator.' }, 400);
        }
      }

      // Update Supabase Auth credentials if needed
      const authUpdates: Record<string, unknown> = {};
      if (payload.email && String(payload.email).trim().toLowerCase() !== target.email) {
        authUpdates.email = String(payload.email).trim().toLowerCase();
        authUpdates.email_confirm = true;
      }
      if (payload.password && String(payload.password).trim().length > 0) {
        const pw = String(payload.password).trim();
        if (pw.length < 6) {
          return jsonResponse({ error: 'Password must be at least 6 characters.' }, 400);
        }
        authUpdates.password = pw;
      }
      if (typeof payload.is_active === 'boolean') {
        authUpdates.ban_duration = payload.is_active ? 'none' : '876000h';
      }

      if (Object.keys(authUpdates).length > 0) {
        const { error: authUpdErr } = await adminClient.auth.admin.updateUserById(targetId, authUpdates);
        if (authUpdErr) {
          return jsonResponse({ error: authUpdErr.message }, 400);
        }
      }

      const dbUpdates: Record<string, unknown> = {};
      if (payload.email) dbUpdates.email = String(payload.email).trim().toLowerCase();
      if (payload.username) dbUpdates.username = String(payload.username).trim().toLowerCase();
      if (payload.name) dbUpdates.name = String(payload.name).trim();
      if (payload.role) dbUpdates.role = payload.role;
      if (typeof payload.is_active === 'boolean') dbUpdates.is_active = payload.is_active;

      const { data: updated, error: updErr } = await adminClient
        .from('staff_users')
        .update(dbUpdates)
        .eq('id', targetId)
        .select('id, email, username, name, role, is_owner, is_active, created_at')
        .single();

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 400);
      }

      return jsonResponse({ user: updated }, 200);
    }

    // ------------------------------------------------------------------------
    // ACTION: DELETE STAFF ACCOUNT
    // ------------------------------------------------------------------------
    if (action === 'delete') {
      const targetId = String(payload.id || '').trim();
      if (!targetId) return jsonResponse({ error: 'Missing staff id' }, 400);
      if (targetId === actor.id) {
        return jsonResponse({ error: 'Cannot delete your own currently logged-in account.' }, 400);
      }

      const { data: target, error: targetErr } = await adminClient
        .from('staff_users')
        .select('id, email, role, is_owner, is_active')
        .eq('id', targetId)
        .single();

      if (targetErr || !target) {
        return jsonResponse({ error: 'Staff user not found.' }, 404);
      }

      const targetIsOwner = Boolean(target.is_owner || target.email?.toLowerCase() === OWNER_EMAIL);
      if (targetIsOwner) {
        return jsonResponse({ error: 'Permission denied: The System Owner account cannot be deleted.' }, 403);
      }
      if (target.role === 'admin' && !actorIsOwner) {
        return jsonResponse({ error: 'Permission denied: Only the System Owner can delete an Administrator account.' }, 403);
      }

      const { count } = await adminClient
        .from('staff_users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'admin')
        .eq('is_active', true)
        .neq('id', targetId);
      if ((count ?? 0) === 0) {
        return jsonResponse({ error: 'Action blocked: Cannot delete the last remaining active Administrator.' }, 400);
      }

      const { error: delAuthErr } = await adminClient.auth.admin.deleteUser(targetId);
      if (delAuthErr) {
        return jsonResponse({ error: delAuthErr.message }, 400);
      }

      // staff_users row cascades automatically on auth.users delete
      return jsonResponse({ deleted: true }, 200);
    }

    return jsonResponse({ error: 'Invalid action' }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Unexpected server error' }, 500);
  }
});
