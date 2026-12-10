class SqlCommitUnconfirmedError extends Error {
  constructor(cause) {
    super("No se pudo confirmar el commit SQL.", { cause });
    this.code = "sql_commit_unconfirmed";
  }
}
const retryable = error => ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(error.code) || [1213, 1205].includes(error.errno);

async function runSqlTransaction(pool, action, { maxAttempts = 3 } = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const connection = await pool.getConnection();
    let committing = false;
    try {
      await connection.beginTransaction();
      const result = await action(connection);
      committing = true;
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback().catch(() => {});
      if (committing) throw new SqlCommitUnconfirmedError(error);
      if (!retryable(error) || attempt === maxAttempts) throw error;
    } finally {
      connection.release();
    }
  }
}
module.exports = { runSqlTransaction, SqlCommitUnconfirmedError };
