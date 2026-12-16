'use strict';

/**
 * Profile — a member's own record: the `account.users` row plus the
 * `account.profiles` extension (about / city / preferences).
 *
 * Read-only as far as services/web is concerned. Identity belongs to
 * services/account (CONTRACTS §1: "no service writes account.* directly, ever"),
 * so this class only shapes what the identity API returns and validates what the
 * profile form sends — the write itself is `POST /api/profile` on account.
 *
 * `validate()` mirrors the account rules verbatim, exactly as Application does for
 * the apply form: the browser gets per-field messages without a round trip, and
 * account still re-checks every one of them.
 */
class Profile {
  static LIMITS = { full_name: 120, city: 80, about: 1000 };
  static CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

  /** @param {{user?: object, profile?: object}} [body] the account payload, verbatim */
  constructor({ user = {}, profile = {} } = {}) {
    this.id = user.id === undefined || user.id === null ? null : Number(user.id);
    this.email = String(user.email || '');
    this.phone = user.phone ? String(user.phone) : '';
    this.fullName = String(user.full_name || '');
    this.role = String(user.role || '');
    this.isVerified = Boolean(user.is_verified);
    this.isSuspended = Boolean(user.is_suspended);
    this.avatarSeed = String(user.avatar_seed || '');
    this.createdAt = user.created_at || null;
    this.lastLoginAt = user.last_login_at || null;

    this.about = String(profile.about || '');
    this.city = String(profile.city || '');
    // An empty JSONB object arrives from PHP as [] — in JS an array is an object, so it
    // has to be ruled out or phone_verified_at et al. would sit on an array.
    const prefs = profile.preferences;
    this.preferences = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
    this.updatedAt = profile.updated_at || null;
  }

  /** @param {object|null} body @returns {Profile|null} null when account had no answer */
  static fromAccount(body) {
    if (!body || !body.user) return null;
    return new Profile(body);
  }

  /** Form fields are never trusted: control bytes out, whitespace trimmed. */
  static clean(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(Profile.CONTROL_CHARS, '')
      .trim();
  }

  /**
   * @param {object} body the profile form / JSON body
   * @returns {{ok: boolean, errors: object, values: {full_name: string, city: string, about: string}}}
   */
  static validate(body = {}) {
    const errors = {};
    const values = {
      full_name: Profile.clean(body.full_name),
      city: Profile.clean(body.city),
      about: Profile.clean(body.about),
    };

    if (values.full_name === '') errors.full_name = 'Please enter your full name.';
    else if (values.full_name.length < 2) errors.full_name = 'Full name is too short.';
    else if (values.full_name.length > Profile.LIMITS.full_name) {
      errors.full_name = `Full name must be ${Profile.LIMITS.full_name} characters or fewer.`;
    }

    if (values.city.length > Profile.LIMITS.city) {
      errors.city = `City must be ${Profile.LIMITS.city} characters or fewer.`;
    }
    if (values.about.length > Profile.LIMITS.about) {
      errors.about = `Keep it to ${Profile.LIMITS.about} characters (${values.about.length} now).`;
    }

    return { ok: Object.keys(errors).length === 0, errors, values };
  }

  get isSeeker() { return this.role === 'seeker'; }

  get initials() {
    const words = String(this.fullName || '?').trim().split(/\s+/).filter(Boolean);
    const letters = words.slice(0, 2).map((w) => w[0]).join('');
    return (letters || '?').toUpperCase();
  }

  get roleLabel() {
    return { seeker: 'Resident', landlord: 'Accommodation Provider', provider: 'Service Professional', staff: 'Staff', admin: 'Admin' }[this.role]
      || (this.role ? this.role : 'Member');
  }

  /** A tenant's phone is only useful once verified — say so rather than print a bare number. */
  get phoneLabel() {
    if (!this.phone) return 'Not set';
    return this.preferences.phone_verified_at ? `${this.phone} (verified)` : this.phone;
  }

  get joinedLabel() { return Profile.dateLabel(this.createdAt); }
  get lastLoginLabel() { return Profile.dateLabel(this.lastLoginAt); }
  get updatedLabel() { return Profile.dateLabel(this.updatedAt); }

  /**
   * Postgres timestamps arrive from PHP as `2026-09-19 10:22:31+00`. Only the date
   * is shown, so it is read off the string: Date parsing of that exact shape is
   * engine-specific and would otherwise print "Invalid date" on a good row.
   */
  static dateLabel(value) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    if (!parts) return '';
    const stamp = Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
    if (Number.isNaN(stamp)) return `${parts[3]}/${parts[2]}/${parts[1]}`;
    return new Date(stamp).toLocaleDateString('en-ZA', {
      day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    });
  }

  /** What the form renders back (a failed save must not lose the typed text). */
  formValues() {
    return { full_name: this.fullName, city: this.city, about: this.about };
  }

  /** Shape of GET /api/profile and POST /api/profile on this service. */
  toJSON() {
    return {
      user: {
        id: this.id,
        email: this.email,
        phone: this.phone || null,
        full_name: this.fullName,
        role: this.role,
        is_verified: this.isVerified,
        avatar_seed: this.avatarSeed,
        created_at: this.createdAt,
        last_login_at: this.lastLoginAt,
      },
      profile: {
        about: this.about,
        city: this.city,
        preferences: this.preferences,
        updated_at: this.updatedAt,
      },
    };
  }
}

module.exports = Profile;
