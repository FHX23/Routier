const nextConfig = {
  rewrites: async () => {
    return [
      {
        source: '/.well-known/cert.pem',
        destination: '/api/well-known/cert.pem',
      },
    ];
  },
};

export default nextConfig;
