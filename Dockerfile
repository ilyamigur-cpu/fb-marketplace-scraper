# Official Apify base image with Node.js 22.
# The brief suggested Node 20, but apify@4 / crawlee@4 declare "node >= 22.15" in their engines,
# so the Node 22 image is used to keep the build reproducible.
FROM apify/actor-node:22

COPY package*.json ./

RUN npm --quiet set progress=false \
    && npm install --omit=dev \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && echo "NPM version:" \
    && npm --version

COPY . ./

CMD ["npm", "start", "--silent"]
