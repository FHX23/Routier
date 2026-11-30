export const SiteConfig = {
  slug: 'site-config',
  access: {
    read: () => true,
    update: ({ req }: { req: { user?: unknown } }) => Boolean(req.user),
  },
  fields: [
    { name: 'siteName', type: 'text', required: true },
  ],
};
