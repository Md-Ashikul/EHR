/** @type {import('next').NextConfig} */
const nextConfig = {
  // Tells Next.js not to bundle native Node modules
  serverExternalPackages: ['@tensorflow/tfjs-node', '@vladmandic/face-api'],
  
  webpack: (config, { isServer }) => {
    // Suppresses the require() warnings from face-api on the client side
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
        crypto: false,
      };
    }
    return config;
  },
};

export default nextConfig;