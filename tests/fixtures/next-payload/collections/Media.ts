const Media = {
  slug: 'media',
  upload: true,
  access: {
    read: () => true,
    create: ({ req }: { req: { user?: unknown } }) => Boolean(req.user),
  },
  fields: [
    { name: 'alt', type: 'text', required: true },
  ],
};

export default Media;
