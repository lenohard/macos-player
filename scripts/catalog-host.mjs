// Build with npm run build:catalog. This service is never packaged in Desktop or Web.
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { CatalogLibrary } from '../src/main/catalog-library'
import { createCatalogServer } from '../src/main/catalog-service'
import { catalogHost } from '../src/main/catalog-protocol'

const { CORNER_PROFILE: directory, BAIDU_ROOT: root, BASE_PATH: basePath = '', PORT = '8987' } = process.env
const port = Number(PORT)
if (!directory || !root || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid host settings')
const desktop = join(directory, 'local-library')
if (existsSync(join(desktop, 'catalog-client'))) throw new Error('Cannot relay a remote catalog')
const host = catalogHost(readFileSync(join(desktop, 'catalog-publisher'), 'utf8'))
const library = new CatalogLibrary(join(desktop, 'library.sqlite'), root,
  [join(desktop, 'covers'), join(directory, 'enrichment', 'covers')])
const server = createCatalogServer(library, { host, basePath })
server.listen(port, '127.0.0.1')
function stop() {
  server.close(() => library.close())
  server.closeAllConnections()
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
