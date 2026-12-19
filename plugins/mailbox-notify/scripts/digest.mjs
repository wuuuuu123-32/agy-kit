// 普通完成通知只存匿名键和时间。先认领再交付，异常保留给人工复核。
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const hash=x=>createHash('sha256').update(x).digest('hex');

export function inbox(dir){
  fs.mkdirSync(dir,{recursive:true});
  const db=new DatabaseSync(path.join(dir,'digest.sqlite'),{timeout:3000});
  db.exec("CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, conv TEXT, stamp INTEGER, state TEXT)");
  const set=db.prepare('UPDATE events SET state=? WHERE id=?');
  const insert=db.prepare("INSERT OR IGNORE INTO events VALUES(?,?,?,'pending')");
  return {
    add(conv,start){
      if(!conv||!Number.isSafeInteger(start)||start<=0)return false;
      return insert.run(hash(JSON.stringify([conv,start])),hash(conv),start).changes===1;
    },
    read(conv,at=Date.now()){
      db.prepare("UPDATE events SET state='read' WHERE conv=? AND stamp<=? AND state='pending'").run(hash(conv),at);
    },
    counts(){return db.prepare('SELECT state,count(*) AS n FROM events GROUP BY state').all();},
    async flush(options,deliver,now=Date.now()){
      if(options.smartDigest!==true||options.draft===true||options.stopped===true)return 0;
      const until=options.focusUntil?Date.parse(options.focusUntil):0;
      if(!Number.isFinite(until)||until>now)return 0;
      let batch;
      db.exec('BEGIN IMMEDIATE');
      try{
        batch=db.prepare("SELECT id FROM events WHERE state='pending'").all();
        for(const {id} of batch)set.run('review',id);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
      if(!batch.length)return 0;
      await deliver(batch.length);
      for(const {id} of batch)set.run('sent',id);
      return batch.length;
    },
    close(){db.close();},
  };
}
