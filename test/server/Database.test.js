const { expect } = require('chai')
const sinon = require('sinon')
const sqlite3 = require('sqlite3')
const Path = require('path')
const os = require('os')
const nodeFs = require('fs')

const fs = require('../../server/libs/fsExtra')
const Logger = require('../../server/Logger')
const Database = require('../../server/Database')
const MigrationManager = require('../../server/managers/MigrationManager')

describe('Database', () => {
  // The tests set these themselves. Afterwards they get the value of the environment back, which other tests rely on
  const envVariables = ['SQLITE_JOURNAL_MODE', 'SQLITE_CACHE_SIZE', 'NUSQLITE3_PATH']

  let tempDir = null
  let originalConfigPath = null
  let originalEnv = null

  const getPragma = async (name, queryOptions = {}) => {
    const [[result]] = await Database.sequelize.query(`PRAGMA ${name}`, { ...queryOptions })
    return result[name]
  }

  beforeEach(() => {
    tempDir = nodeFs.mkdtempSync(Path.join(os.tmpdir(), 'abs-database-test-'))
    originalConfigPath = global.ConfigPath
    global.ConfigPath = tempDir
    Database.dbPath = Path.join(tempDir, 'absdatabase.sqlite')

    originalEnv = {}
    for (const envVariable of envVariables) {
      originalEnv[envVariable] = process.env[envVariable]
      delete process.env[envVariable]
    }

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
  })

  afterEach(async () => {
    sinon.restore()
    global.ConfigPath = originalConfigPath
    for (const envVariable of envVariables) {
      if (originalEnv[envVariable] === undefined) delete process.env[envVariable]
      else process.env[envVariable] = originalEnv[envVariable]
    }

    await Database.sequelize.close()
    Database.readQueryOptions = {}
    await fs.remove(tempDir)
  })

  describe('connect', () => {
    it('should use WAL mode with synchronous NORMAL', async () => {
      expect(await Database.connect()).to.be.true

      expect(await getPragma('journal_mode')).to.equal('wal')
      expect(await getPragma('synchronous')).to.equal(1)
    })

    it('should use the journal mode of the SQLITE_JOURNAL_MODE env variable', async () => {
      process.env.SQLITE_JOURNAL_MODE = 'DELETE'

      await Database.connect()
      await Database.openReadConnection()

      expect(await getPragma('journal_mode')).to.equal('delete')
      // Without WAL mode a second connection would block writes while it reads
      expect(Database.readQueryOptions).to.deep.equal({})
    })

    it('should run the statements of each connection one after another', async () => {
      const serializeSpy = sinon.spy(sqlite3.Database.prototype, 'serialize')

      await Database.connect()
      await Database.openReadConnection()

      // Without a callback the connection stays in serialize mode, statements that overlap on a connection block the event loop
      expect(serializeSpy.getCalls().filter((call) => !call.args.length)).to.have.length(2)
    })
  })

  describe('openReadConnection', () => {
    it('should open a second connection for queries with readQueryOptions', async () => {
      process.env.SQLITE_CACHE_SIZE = '-4000'
      await Database.connect()
      expect(Database.readQueryOptions).to.deep.equal({})

      await Database.openReadConnection()

      expect(Database.readQueryOptions).to.deep.equal({ uuid: 'read' })
      expect(Object.keys(Database.sequelize.connectionManager.connections)).to.have.members(['default', 'read'])
      expect(await getPragma('cache_size', Database.readQueryOptions)).to.equal(-4000)
    })

    it('should load the extension for the second connection', async () => {
      process.env.NUSQLITE3_PATH = '/path/to/libnusqlite3'
      const loadExtensionStub = sinon.stub(sqlite3.Database.prototype, 'loadExtension').callsArg(1)

      await Database.connect()
      await Database.openReadConnection()

      const connections = Database.sequelize.connectionManager.connections
      expect(loadExtensionStub.calledTwice).to.be.true
      expect(loadExtensionStub.alwaysCalledWith('/path/to/libnusqlite3')).to.be.true
      expect(loadExtensionStub.thisValues).to.deep.equal([connections.default, connections.read])
    })
  })

  describe('vacuum', () => {
    beforeEach(async () => {
      await Database.connect()
      await Database.sequelize.query('CREATE TABLE test (value TEXT)')
      await Database.sequelize.query(`INSERT INTO test (value) WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 2000) SELECT hex(randomblob(500)) FROM numbers`)
    })

    it('should give the unused space back when a large part of the database file is unused', async () => {
      await Database.sequelize.query('DELETE FROM test WHERE rowid > 500')
      await Database.sequelize.query('PRAGMA wal_checkpoint(TRUNCATE)')
      const sizeBefore = nodeFs.statSync(Database.dbPath).size

      await Database.vacuum()

      expect(await getPragma('freelist_count')).to.equal(0)
      expect(nodeFs.statSync(Database.dbPath).size).to.be.below(sizeBefore / 2)
      const [[{ count }]] = await Database.sequelize.query('SELECT count(*) AS count FROM test')
      expect(count).to.equal(500)
    })

    it('should not run VACUUM when only a small part of the database file is unused', async () => {
      await Database.sequelize.query('DELETE FROM test WHERE rowid > 1950')
      const querySpy = sinon.spy(Database.sequelize, 'query')

      await Database.vacuum()

      expect(querySpy.calledWith('VACUUM')).to.be.false
    })
  })

  describe('init', () => {
    it('should open the read connection after ANALYZE', async () => {
      // A connection only loads the table statistics once. With other statistics a query can return rows with equal sort keys in another order
      sinon.stub(MigrationManager.prototype, 'init').resolves()
      sinon.stub(MigrationManager.prototype, 'runMigrations').resolves()
      sinon.stub(Database, 'buildModels').resolves()
      sinon.stub(Database, 'addTriggers').resolves()
      sinon.stub(Database, 'loadData').resolves()
      const openReadConnectionStub = sinon.stub(Database, 'openReadConnection').resolves()
      const connect = Database.connect.bind(Database)
      let querySpy = null
      sinon.stub(Database, 'connect').callsFake(async () => {
        const isConnected = await connect()
        querySpy = sinon.spy(Database.sequelize, 'query')
        return isConnected
      })

      await Database.init()

      expect(openReadConnectionStub.calledOnce).to.be.true
      expect(querySpy.withArgs('ANALYZE').calledBefore(openReadConnectionStub)).to.be.true
    })
  })
})
