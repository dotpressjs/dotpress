import { createRouter, notFoundError } from '@dotpress/core'
import { requireAuth, requireRole } from '@dotpress/auth'
import { z } from 'zod'
import type { Note as StoredNote, NoteStore } from './notes.ts'
import type { Store, User } from './store.ts'

const PublicUser = z
  .object({
    id: z.uuid(),
    email: z.email(),
    emailVerified: z.boolean(),
    role: z.enum(['user', 'admin']),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'User' })

const Note = z
  .object({ id: z.uuid(), text: z.string(), createdAt: z.iso.datetime() })
  .meta({ id: 'Note' })

/** Never returns the password hash. */
const toPublicUser = ({ id, email, emailVerified, role, createdAt }: User) => ({
  id,
  email,
  emailVerified,
  role,
  createdAt,
})

/** The owner is the authenticated user: not returned. */
const toPublicNote = ({ id, text, createdAt }: StoredNote) => ({
  id,
  text,
  createdAt,
})

const NOTE_NOT_FOUND = 'Note not found'

/** Notes of the authenticated user: every route of the group requires it. */
export const notesRouter = (notes: NoteStore) => {
  const router = createRouter()
  const group = router.createGroup('/notes', [requireAuth])

  group.defineRoute({
    path: '/',
    schema: (z) => ({ response: z.array(Note) }),
    meta: { summary: 'List my notes', tags: ['notes'] },
    handler: async ({ user }) =>
      (await notes.listByOwner(user.id)).map(toPublicNote),
  })

  group.defineRoute({
    method: 'post',
    path: '/',
    status: 201,
    schema: (z) => ({
      body: z.object({ text: z.string().trim().min(1).max(1000) }),
      response: Note,
    }),
    meta: { summary: 'Create a note', tags: ['notes'] },
    handler: async ({ req, user }) =>
      toPublicNote(await notes.create(user.id, req.body.text)),
  })

  group.defineRoute({
    path: '/:id',
    schema: () => ({ response: Note }),
    meta: {
      summary: 'Get a note',
      tags: ['notes'],
      responses: { 404: NOTE_NOT_FOUND },
    },
    handler: async ({ req, user }) => {
      const note = await notes.get(req.params.id)
      // The notes of other users answer 404, not 403: their existence is
      // not revealed.
      if (!note || note.ownerId !== user.id) {
        return notFoundError(NOTE_NOT_FOUND)
      }
      return toPublicNote(note)
    },
  })

  return router
}

/** Administration: admins only (401 without user, 403 without the role). */
export const adminRouter = (store: Store) => {
  const router = createRouter()

  router.createGroup('/admin', [requireRole('admin')]).defineRoute({
    path: '/users',
    schema: (z) => ({ response: z.array(PublicUser) }),
    meta: { summary: 'List the users', tags: ['admin'] },
    handler: async () => (await store.users.list()).map(toPublicUser),
  })

  return router
}
