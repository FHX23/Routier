import { buildConfig } from 'payload';
import Articles from './collections/Articles';
import Media from './collections/Media';
import Users from './collections/Users';
import { SiteConfig } from './globals/SiteConfig';

export default buildConfig({
  collections: [Articles, Media, Users],
  globals: [SiteConfig],
});
