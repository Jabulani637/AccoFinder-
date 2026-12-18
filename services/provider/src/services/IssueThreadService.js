'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { ViewHelpers } = require('../core/ViewHelpers');

/**
 * IssueThreadService — the conversation on a work order, and the media attached to it
 * (db/migrations/2026-12-18-issue-thread.sql).
 *
 * Why this exists as its own class rather than more methods on MaintenanceService: `MaintenanceService`
 * is the state machine's keeper — which move is legal, from which state, by whom — and a thread post
 * changes no state at all. Mixing them would put "can I type a sentence" behind the same guard as
 * "can I mark this job complete", which is how a support conversation ends up blocked the day somebody
 * cancels the job.
 *
 * Three rules, each stated once:
 *  - **Parties only.** The writer must be the request's `tenant_id`, `landlord_id` or `provider_id`. That
 *    is §5 said for words instead of for transitions, and it is checked against the row rather than
 *    against the caller's claim: the service token proves a peer service, not a person. Staff notes are
 *    not in the thread — they are `landlord_note` and `request_status_history`, where they already are.
 *  - **A job that is shut is quiet.** `confirmed`, `cancelled` and `declined` accept no new posts. The
 *    tenant's evidence and the host's answer are the record of what happened; appending to a closed file
 *    is a different claim, and re-opening it is a transition, not a message.
 *  - **Caps come from config.** `CF_MAX_JOB_PHOTOS` still means "images per post"; video has its own two
 *    numbers (`CF_MAX_POST_VIDEOS`, `CF_MAX_VIDEO_BYTES`) and the whole job has a ceiling
 *    (`CF_MAX_REQUEST_MEDIA`), because a per-post allowance alone is how a six-week dispute fills a disk
 *    one legitimate upload at a time.
 *
 * Media bytes go through the same pipeline a provider's completion photos do (`core/Photos`): staged
 * outside the published tree, header-proved, then written. A post whose file failed to be proved is
 * refused and the staging copies are discarded, so a refusal leaves nothing behind.
 */
class IssueThreadService {
  /** The states in which nothing may be added. */
  static CLOSED = ['confirmed', 'cancelled', 'declined'];
  static BODY_MAX = 4000;

  /** Storage prefix for thread media — `issue-media`, kept apart from a provider's `job-photos`. */
  get prefix() { return this.config.uploads.issuePrefix; }

  constructor({ config, photos, thread, identity = null, notify = null, logger = null }) {
    this.config = config;
    this.photos = photos;
    this.thread = thread;
    this.identity = identity;
    this.notify = notify;
    this.logger = logger;
    this.fmt = new ViewHelpers(config);
    /** One promise-returning multer handler for every multipart post on this surface. */
    this.upload = photos.uploader(config.uploads.maxPerPost, {
      videos: true,
      field: config.uploads.mediaField,
    });
  }

  static requestId(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.notFound('No such maintenance request');
    return id;
  }

  static actorId(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.badRequest('bad_user_id', 'A thread post names the person writing it');
    return id;
  }

  /** Which of the three parties this person is, or null when they are nobody on this job. */
  static roleOf(parties, actorId) {
    if (!parties) return null;
    const me = String(actorId);
    if (parties.tenant_id && String(parties.tenant_id) === me) return 'tenant';
    if (parties.landlord_id && String(parties.landlord_id) === me) return 'landlord';
    if (parties.provider_id && String(parties.provider_id) === me) return 'provider';
    return null;
  }

  static isOpen(parties) {
    return Boolean(parties) && !IssueThreadService.CLOSED.includes(String(parties.status))
      && !parties.confirmed_at;
  }

  /**
   * The one sentence a blocked composer needs, said from the row's actual state. "You cannot post" is not
   * the same news as "nobody can post any more", and the second is the one a member stops arguing with.
   */
  closedNote(parties) {
    const status = String(parties && parties.status || '');
    if (status === 'confirmed') {
      return `The host closed this job on ${this.fmt.dateTime(parties.confirmed_at || parties.created_at)}. `
        + 'Anything further goes to the help desk rather than onto a finished record.';
    }
    if (status === 'declined') return 'The host declined this report, so the thread is closed. You can report it again with more detail.';
    if (status === 'cancelled') return 'This job was cancelled, so nothing can be added to it.';
    return 'This job is not open for posts right now.';
  }

  /** Caps, in the words a form prints, all read from config. */
  caps() {
    const uploads = this.config.uploads;
    return {
      photos_per_post: uploads.maxPerJob,
      videos_per_post: uploads.maxPerPostVideos,
      files_per_post: uploads.maxPerPost,
      media_per_request: uploads.maxPerRequest,
      photo_bytes: uploads.maxBytes,
      video_bytes: uploads.maxVideoBytes,
      photo_bytes_label: this.fmt.megabytes(uploads.maxBytes),
      video_bytes_label: this.fmt.megabytes(uploads.maxVideoBytes),
      field: uploads.mediaField,
      label: this.photos.capLabel({ videos: true }),
    };
  }

  // ------------------------------------------------- the report's own media (raised by web)

  /**
   * Prove and publish a report's files BEFORE the request row exists, so the caller can put the INSERTs
   * in the same transaction as the job and roll the bytes back if the job turns out to be impossible.
   * @returns {Promise<Array>} what `core/Photos.accept` returned
   */
  async stageReportMedia(files) {
    const list = Array.isArray(files) ? files : [files].filter(Boolean);
    if (!list.length) return [];
    const uploads = this.config.uploads;
    const counted = IssueThreadService.tally(list);
    if (counted.photos > uploads.maxPerJob) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(`A report carries a maximum of ${uploads.maxPerJob} photos — you sent ${counted.photos}`);
    }
    if (counted.videos > uploads.maxPerPostVideos) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(
        `A report carries a maximum of ${uploads.maxPerPostVideos} videos — you sent ${counted.videos}`
      );
    }
    // A brand-new job has no other files, so its per-job ceiling is the same number here. It is checked
    // anyway: the message a member needs is "that is too many files for one job", not a mystery refusal
    // later when they try to reply with a photo of the same leak.
    if (list.length > uploads.maxPerRequest) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(
        `A job holds ${uploads.maxPerRequest} files in total — you sent ${list.length} with the report`
      );
    }
    return this.photos.accept(list, { prefix: this.prefix, videos: true });
  }

  /** Rows for a freshly created request. Runs inside the caller's transaction. */
  async storeReportMedia(target, requestId, authorId, accepted) {
    const rows = [];
    let position = 0;
    for (const file of accepted || []) {
      // eslint-disable-next-line no-await-in-loop
      const row = await this.thread.insertAttachment(target, {
        requestId,
        messageId: null,
        authorId,
        kind: file.type === 'video' ? 'video' : 'photo',
        path: file.key,
        mime: file.mime,
        bytes: file.size,
        position: position++,
      });
      if (row) rows.push(row);
    }
    return rows;
  }

  /** Undo `stageReportMedia` when the transaction that needed it failed. */
  async abandonReportMedia(accepted) {
    await this.photos.rollback(accepted);
  }

  // ------------------------------------------------------------------------ posting

  /**
   * A reply from any one of the three parties, with optional media.
   * @param {{requestId:number, actorId:number, body?:string, files?:Array}} input
   */
  async post({ requestId: rawId, actorId: rawActor, body = '', files = [] } = {}) {
    const requestId = IssueThreadService.requestId(rawId);
    const actorId = IssueThreadService.actorId(rawActor);
    const parties = await this.thread.parties(requestId);
    if (!parties) throw HttpError.notFound('No such maintenance request');
    const role = IssueThreadService.roleOf(parties, actorId);
    if (!role) {
      throw HttpError.forbidden(
        `You are not a party on job #${requestId} — its tenant is ${parties.tenant_id || 'unset'}, `
        + `its host is ${parties.landlord_id}, and its provider is ${parties.provider_id || 'none'}.`,
        'not_on_this_job'
      );

    }
    if (!IssueThreadService.isOpen(parties)) throw HttpError.conflict(this.closedNote(parties));

    const text = Validators.text(body, { max: IssueThreadService.BODY_MAX, name: 'Your message' });
    if (text.error) throw HttpError.validation('Check the highlighted fields', { body: text.error });

    const list = Array.isArray(files) ? files : [files].filter(Boolean);
    if (!text.value && !list.length) {
      throw HttpError.validation('Say something, or attach a photo.', { body: 'Write a message or add a photo or clip.' });
    }

    /**
     * The files are proved and published BEFORE the message row is written, and the rows go in one
     * transaction after that. The order matters twice over: a post whose clip turns out to be a text file
     * must not leave an empty speech bubble hanging on the thread, and a message whose rows then fail must
     * not leave the bytes on disk under a name no row holds. (Writing the message first, as an earlier draft
     * of this method did, produced exactly the first of those — a refused upload left a blank post.)
     */
    const accepted = list.length ? await this.#acceptForPost(requestId, list) : [];
    let message;
    let attachments = [];
    try {
      const rows = await this.dbWrite(async (tx) => {
        const created = await this.thread.insertMessage(tx, { requestId, authorId: actorId, body: text.value });
        if (!created) return null;
        const written = [];
        for (const file of accepted) {
          // eslint-disable-next-line no-await-in-loop
          const row = await this.thread.insertAttachment(tx, {
            requestId,
            messageId: created.id,
            authorId: actorId,
            kind: file.type === 'video' ? 'video' : 'photo',
            path: file.key,
            mime: file.mime,
            bytes: file.size,
            position: written.length,
          });
          if (row) written.push(row);
        }
        return { created, written };
      });
      if (!rows) throw HttpError.notFound('No such maintenance request');
      message = rows.created;
      attachments = rows.written;
    } catch (err) {
      await this.photos.rollback(accepted);
      throw err;
    }

    if (this.logger) {
      this.logger.info(`request #${requestId} post by ${role}=${actorId} media=${attachments.length}`);
    }
    const told = await this.#tell({
      parties,
      role,
      authorId: actorId,
      body: text.value,
      counts: {
        photos: attachments.filter((a) => a.kind !== 'video').length,
        videos: attachments.filter((a) => a.kind === 'video').length,
      },
    });
    if (this.logger && told.length) {
      this.logger.info(`request #${requestId} post told ${told.map((t) => `${t.to}:${t.user_id}`).join(',')}`);
    }
    return { role, message, attachments, told };
  }

  /**
   * Caps for one post, then the store step. The per-class counts multer cannot know are checked here,
   * from the files it staged.
   */
  async #acceptForPost(requestId, list) {
    const uploads = this.config.uploads;
    const counted = IssueThreadService.tally(list);
    if (counted.photos > uploads.maxPerJob) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(`A post carries a maximum of ${uploads.maxPerJob} photos — you sent ${counted.photos}`);
    }
    if (counted.videos > uploads.maxPerPostVideos) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(
        `A post carries a maximum of ${uploads.maxPerPostVideos} videos — you sent ${counted.videos}`
      );
    }
    const onJob = await this.thread.countAttachments(requestId);
    if (onJob.total + list.length > uploads.maxPerRequest) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(
        `This job holds ${uploads.maxPerRequest} files and already has ${onJob.total} — `
        + 'remove one, or send the rest in a new message later.',
        { limit: uploads.maxPerRequest, existing: onJob.total, sent: list.length }
      );
    }
    return this.photos.accept(list, { prefix: this.prefix, videos: true });
  }

  /** multer gives bytes, not classes: count by what the names claim, and let `accept()` have the final say. */
  static tally(files) {
    const out = { photos: 0, videos: 0 };
    for (const file of files || []) {
      const mime = String(file.mimetype || '').toLowerCase();
      const ext = String(file.filename || '').split('.').pop().toLowerCase();
      const video = mime.startsWith('video/') || ['mp4', 'm4v', 'mov', 'webm'].includes(ext);
      if (video) out.videos += 1;
      else out.photos += 1;
    }
    return out;
  }

  /**
   * One transaction for one post, because a message and its files are a single claim. If the third
   * attachment's INSERT fails, the bubble that promised three files must not stay on the thread — and the
   * two bytes already published must not be stranded under rows nobody reads. The repository methods take a
   * target for exactly this reason; `core/Db.withTransaction` supplies it.
   */
  dbWrite(work) {
    return this.thread.db.withTransaction(work);
  }

  // ------------------------------------------------------------- notifications (§6)

  /**
   * Where a bell row lands, per reader. Three answers, not one: the host answers from their own desk, the
   * tradesperson from the job they were sent, and the resident from the issue page on the public site. A
   * notification that guesses is a notification that gets muted.
   */
  linkFor(role, requestId) {
    if (role === 'landlord') return `${this.config.portalUrl}/maintenance/${requestId}`;
    if (role === 'provider') return `${this.config.selfUrl}/jobs/${requestId}`;
    return `${this.config.webUrl}/issues/${requestId}`;
  }

  /** The sender's first name, or nothing at all. A notice that says "User #4812 replied" is a notice about a database. */
  async #nameOf(id) {
    if (!this.identity) return '';
    try {
      const card = await this.identity.user(id);
      return this.identity.displayName(card, id) || '';
    } catch {
      return '';
    }
  }

  /**
   * Tell the other parties. §6 said for a conversation: nobody is notified about their own words.
   * `NotifyClient.send` swallows its own failures (fire-and-forget behind a breaker), so a notify service
   * that is down costs a log line at the caller, never the post the person just wrote.
   */
  async #tell({ parties, role, authorId, body, counts }) {
    if (!this.notify) return [];
    const targets = [
      ['tenant', parties.tenant_id],
      ['landlord', parties.landlord_id],
      ['provider', parties.provider_id],
    ].filter(([who, id]) => who !== role && id && String(id) !== String(authorId));
    if (!targets.length) return [];

    const sender = await this.#nameOf(authorId);
    const media = counts.photos + counts.videos;
    const vars = {
      request_id: String(parties.id),
      request_title: parties.title || '',
      sender_name: sender,
      author_role: role,
      // An empty body means the post IS the files, so the notice says what arrived rather than quoting nothing.
      body: body || (media ? `${media} ${media === 1 ? 'file' : 'files'} attached` : ''),
      photos: counts.photos,
      videos: counts.videos,
    };
    const sent = [];
    for (const [who, id] of targets) {
      // eslint-disable-next-line no-await-in-loop
      const out = await this.notify.send({
        recipient: Number(id), kind: 'issue.post', vars, link: this.linkFor(who, parties.id),
      });
      sent.push({ to: who, user_id: String(id), ok: out && out.ok !== false });
    }
    return sent;
  }

  /**
   * A resident's report is news to the host, and provider is the only service that knows a job exists: web
   * forwards what the member typed, and portal's queue is a page the host has to already be reading. So the
   * notice is raised here, after the row and its files are committed. A host-raised job has nobody to tell —
   * the raiser and the owner are one account (roles brief §7), and a bell that rings for your own ticket is a
   * bell that gets muted.
   */
  async announceReport(row, { authorId = null, media = [] } = {}) {
    if (!this.notify || !row) return [];
    const landlordId = Validators.positiveId(row.landlord_id);
    if (!landlordId || String(landlordId) === String(authorId || '')) return [];
    const counts = { photos: 0, videos: 0 };
    for (const file of media || []) counts[file.type === 'video' ? 'videos' : 'photos'] += 1;
    const sender = await this.#nameOf(authorId || row.raised_by || row.tenant_id);
    const out = await this.notify.send({
      recipient: landlordId,
      kind: 'issue.reported',
      vars: {
        request_id: String(row.id),
        request_title: row.title || '',
        sender_name: sender,
        tenant_name: sender,
        photos: counts.photos,
        videos: counts.videos,
        place_label: row.place_label || row.listing_title || '',
        urgency: row.urgency || 'standard',
      },
      link: this.linkFor('landlord', row.id),
    });
    return [{ to: 'landlord', user_id: String(landlordId), ok: out && out.ok !== false }];
  }

  // --------------------------------------------------------------------- reads

  /**
   * One thread file, for the only route allowed to serve it.
   *
   * What a browser holds is `/media/issue-media/<uuid>.jpg`; the attachment row is the only thing
   * that says which job that photograph belongs to. So the row is read first, the same party rule
   * the thread uses runs second, and only then does a byte leave the disk. This is why the static
   * mount in `core/App` stops short of this prefix: a static handler has no idea who is calling,
   * and a uuid is a secret only until the URL is pasted anywhere, logged, or leaked in a Referrer.
   *
   * @returns {Promise<{path: string, mime: string, bytes: number}>} the file to stream
   */
  async fileFor(rawActor, rawKey) {
    const actorId = Number(rawActor);
    if (!actorId) throw HttpError.badRequest('bad_user_id', 'A file read names the person asking for it');

    /** Inside the mount, `/media` is already gone: the key arrives as `issue-media/<uuid>.jpg`. */
    const clean = String(rawKey || '').replace(/^\/+/, '');
    if (!clean.startsWith(`${this.prefix}/`) || clean.includes('..')) throw HttpError.notFound('No such file');

    const row = await this.thread.attachmentByPath(clean);
    if (!row) throw HttpError.notFound('No such file');
    const parties = await this.thread.parties(row.request_id);
    if (!parties || !IssueThreadService.roleOf(parties, actorId)) {
      throw HttpError.forbidden('Only the tenant, the host and the assigned provider can open this file.', 'not_on_this_job');
    }
    const abs = this.photos.store.target(row.path);
    if (!abs) throw HttpError.notFound('No such file');
    return { path: abs, mime: row.mime, bytes: Number(row.bytes) || 0 };
  }

  /**
   * The whole thread as one payload, for web's issue page and portal's job page.
   * Named `read`, not `thread`: `this.thread` is the repository, and an instance property would shadow a
   * method of the same name — the class would boot and every call would fail with "is not a function".
   * @param {number|string} rawId the request
   * @param {number|string} rawActor whoever asked (must be a party)
   * @param {{request?: object}} [context] the caller's already-read request, to skip a second read
   */
  async read(rawId, rawActor, { request = null } = {}) {
    const requestId = IssueThreadService.requestId(rawId);
    const actorId = rawActor ? Number(rawActor) : null;
    const parties = request || await this.thread.parties(requestId);
    if (!parties) throw HttpError.notFound('No such maintenance request');
    /*
     * A read that named no viewer used to answer in full: the party rule below was written
     * `if (actorId && !role)`, so omitting the actor skipped it, and every `/internal` route
     * trusts whoever holds the shared token. That is a tenant's photographs and the argument
     * around them, handed to whoever dialled, with nothing recorded about who asked. The viewer
     * is now part of the request — a call that cannot name one does not get the thread.
     */
    if (!actorId) throw HttpError.badRequest('bad_user_id', 'A thread read names the person asking for it');
    const role = IssueThreadService.roleOf(parties, actorId);
    if (!role) {
      throw HttpError.forbidden('Only the tenant, the host and the assigned provider can read this thread.', 'not_on_this_job');
    }

    const [messages, attachments] = await Promise.all([
      this.thread.messagesFor(requestId),
      this.thread.attachmentsFor(requestId),
    ]);
    const cards = this.identity
      ? await this.identity.users([
        ...messages.map((m) => m.author_id),
        ...attachments.map((a) => a.author_id),
      ].filter(Boolean))
      : new Map();
    const named = (id) => (this.identity
      ? this.identity.displayName(cards.get(String(id)), id)
      : `User #${id}`);
    const open = IssueThreadService.isOpen(parties);

    const items = attachments.map((row) => ({
      id: String(row.id),
      request_id: String(row.request_id),
      message_id: row.message_id === null || row.message_id === undefined ? null : String(row.message_id),
      kind: row.kind,
      mime: row.mime,
      bytes: Number(row.bytes || 0),
      bytes_label: this.fmt.megabytes(Number(row.bytes || 0)),
      path: row.path,
      url: this.photos.publicUrl(row.path),
      position: Number(row.position || 0),
      author_id: String(row.author_id),
      author_name: named(row.author_id),
      author_role: IssueThreadService.roleOf(parties, row.author_id) || 'other',
      at: row.created_at,
      at_label: this.fmt.dateTime(row.created_at),
      /** R6's shape for a thread: the person who sent a file may take it back while the job is open. */
      can_delete: open && Boolean(actorId) && String(row.author_id) === String(actorId),
      delete_url: `/internal/requests/${requestId}/attachments/${row.id}`,
    }));

    const byMessage = new Map();
    const reportMedia = [];
    for (const item of items) {
      if (!item.message_id) { reportMedia.push(item); continue; }
      if (!byMessage.has(item.message_id)) byMessage.set(item.message_id, []);
      byMessage.get(item.message_id).push(item);
    }

    const posts = messages.map((row) => ({
      id: String(row.id),
      author_id: String(row.author_id),
      author_name: named(row.author_id),
      author_role: IssueThreadService.roleOf(parties, row.author_id) || 'other',
      body: row.body,
      at: row.created_at,
      at_label: this.fmt.dateTime(row.created_at),
      mine: Boolean(actorId) && String(row.author_id) === String(actorId),
      attachments: byMessage.get(String(row.id)) || [],
    }));

    const uploads = this.config.uploads;
    /**
     * What the NEXT post can carry. The per-post allowance and the whole-job headroom are different numbers,
     * and a composer that is shown the first alone will offer a form that fails, while one shown the second
     * alone will refuse a sixth photo on a job that has twenty-two slots free. So each class is capped by
     * both, and `media` is the job's own room.
     */
    const room = Math.max(0, uploads.maxPerRequest - items.length);

    return {
      request_id: String(requestId),
      status: parties.status,
      open,
      my_role: role,
      can_reply: Boolean(role) && open,
      note: role ? (open ? '' : this.closedNote(parties)) : 'Only the people on this job can read its thread.',
      caps: this.caps(),
      remaining: {
        photos: Math.min(uploads.maxPerJob, room),
        videos: Math.min(uploads.maxPerPostVideos, room),
        media: room,
      },
      media_count: items.length,
      report_media: reportMedia,
      posts,
      attachments: items,
    };
  }

  /**
   * The list-page numbers: how much evidence and how many posts each job has, and when the thread last
   * moved. Missing ids come back absent rather than zeroed — a caller that asked for 60 jobs gets 60 rows
   * only when 60 exist.
   */
  async summaries(requestIds) {
    const map = await this.thread.summaryFor(requestIds);
    const out = new Map();
    for (const [key, row] of map.entries()) {
      out.set(key, {
        photos: Number(row.photos || 0),
        videos: Number(row.videos || 0),
        posts: Number(row.posts || 0),
        last_activity_at: row.last_activity_at || null,
        last_activity_label: row.last_activity_at ? this.fmt.ago(row.last_activity_at) : '',
      });
    }
    return out;
  }

  /** Take one file back. The author only, while the job is open — the SQL says it, this names the reason. */
  async removeAttachment(rawAttachmentId, rawActor) {
    const attachmentId = Validators.positiveId(rawAttachmentId);
    const actorId = IssueThreadService.actorId(rawActor);
    if (!attachmentId) throw HttpError.notFound('No such attachment');
    const removed = await this.thread.deleteOwn({ authorId: actorId, attachmentId });
    if (!removed) {
      const row = await this.thread.findOwn({ authorId: actorId, attachmentId });
      if (!row) throw HttpError.notFound('That file is not one you posted here');
      const parties = await this.thread.parties(row.request_id);
      throw HttpError.conflict(this.closedNote(parties || { status: 'confirmed' }));
    }
    const unlinked = await this.photos.remove(removed.path);
    if (this.logger) {
      this.logger.info(`request #${removed.request_id} attachment ${removed.id} removed by ${actorId} `
        + `stored file ${unlinked ? 'deleted' : 'already gone'}`);
    }
    return { deleted: String(removed.id), request_id: String(removed.request_id) };
  }
}

module.exports = { IssueThreadService };
