import sqlite3
import hashlib
import datetime
from contextlib import contextmanager

DB_FILE = 'trading_simulator.db'

@contextmanager
def get_db():
    """数据库连接上下文管理器"""
    conn = sqlite3.connect(DB_FILE)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    except Exception as e:
        conn.rollback()
        raise e
    finally:
        conn.close()

def init_db():
    """初始化数据库表"""
    with get_db() as conn:
        cursor = conn.cursor()
        
        # 用户表
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                email TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                last_login TIMESTAMP
            )
        ''')
        
        # 交易记录表
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS trading_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                dataset TEXT NOT NULL,
                timeframe TEXT NOT NULL,
                initial_balance REAL NOT NULL,
                final_equity REAL NOT NULL,
                total_return REAL NOT NULL,
                total_trades INTEGER NOT NULL,
                wins INTEGER NOT NULL,
                losses INTEGER NOT NULL,
                win_rate REAL NOT NULL,
                profit_factor REAL NOT NULL,
                max_drawdown REAL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users (id)
            )
        ''')
        
        # 用户最佳成绩表
        cursor.execute('''
            CREATE TABLE IF NOT EXISTS user_best_scores (
                user_id INTEGER PRIMARY KEY,
                best_return REAL DEFAULT 0,
                best_win_rate REAL DEFAULT 0,
                best_profit_factor REAL DEFAULT 0,
                total_sessions INTEGER DEFAULT 0,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users (id)
            )
        ''')
        
        conn.commit()

def hash_password(password):
    """密码哈希"""
    return hashlib.sha256(password.encode()).hexdigest()

def register_user(username, password, email=None):
    """注册新用户"""
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            password_hash = hash_password(password)
            cursor.execute(
                'INSERT INTO users (username, password_hash, email) VALUES (?, ?, ?)',
                (username, password_hash, email)
            )
            user_id = cursor.lastrowid
            
            # 初始化用户最佳成绩
            cursor.execute(
                'INSERT INTO user_best_scores (user_id) VALUES (?)',
                (user_id,)
            )
            
            return {'success': True, 'user_id': user_id, 'username': username}
    except sqlite3.IntegrityError:
        return {'success': False, 'error': '用户名已存在'}
    except Exception as e:
        return {'success': False, 'error': str(e)}

def login_user(username, password):
    """用户登录"""
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            password_hash = hash_password(password)
            cursor.execute(
                'SELECT id, username FROM users WHERE username = ? AND password_hash = ?',
                (username, password_hash)
            )
            user = cursor.fetchone()
            
            if user:
                # 更新最后登录时间
                cursor.execute(
                    'UPDATE users SET last_login = ? WHERE id = ?',
                    (datetime.datetime.now(), user['id'])
                )
                return {
                    'success': True,
                    'user_id': user['id'],
                    'username': user['username']
                }
            else:
                return {'success': False, 'error': '用户名或密码错误'}
    except Exception as e:
        return {'success': False, 'error': str(e)}

def save_trading_session(user_id, session_data):
    """保存交易记录"""
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            
            # 插入交易记录
            cursor.execute('''
                INSERT INTO trading_sessions 
                (user_id, dataset, timeframe, initial_balance, final_equity, 
                 total_return, total_trades, wins, losses, win_rate, profit_factor)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ''', (
                user_id,
                session_data['dataset'],
                session_data['timeframe'],
                session_data['initial_balance'],
                session_data['final_equity'],
                session_data['total_return'],
                session_data['total_trades'],
                session_data['wins'],
                session_data['losses'],
                session_data['win_rate'],
                session_data['profit_factor']
            ))
            
            # 更新用户最佳成绩
            cursor.execute('''
                UPDATE user_best_scores 
                SET best_return = MAX(best_return, ?),
                    best_win_rate = MAX(best_win_rate, ?),
                    best_profit_factor = MAX(best_profit_factor, ?),
                    total_sessions = total_sessions + 1,
                    updated_at = ?
                WHERE user_id = ?
            ''', (
                session_data['total_return'],
                session_data['win_rate'],
                session_data['profit_factor'],
                datetime.datetime.now(),
                user_id
            ))
            
            return {'success': True}
    except Exception as e:
        return {'success': False, 'error': str(e)}

def get_leaderboard(metric='total_return', limit=100):
    """获取排行榜
    metric: 'total_return', 'win_rate', 'profit_factor'
    """
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            
            if metric == 'total_return':
                order_by = 'best_return DESC'
                metric_col = 'best_return'
            elif metric == 'win_rate':
                order_by = 'best_win_rate DESC'
                metric_col = 'best_win_rate'
            elif metric == 'profit_factor':
                order_by = 'best_profit_factor DESC'
                metric_col = 'best_profit_factor'
            else:
                return {'success': False, 'error': '无效的排行指标'}
            
            cursor.execute(f'''
                SELECT 
                    u.username,
                    bs.best_return,
                    bs.best_win_rate,
                    bs.best_profit_factor,
                    bs.total_sessions,
                    bs.updated_at
                FROM user_best_scores bs
                JOIN users u ON bs.user_id = u.id
                WHERE bs.total_sessions > 0
                ORDER BY {order_by}
                LIMIT ?
            ''', (limit,))
            
            rows = cursor.fetchall()
            leaderboard = []
            for i, row in enumerate(rows, 1):
                leaderboard.append({
                    'rank': i,
                    'username': row['username'],
                    'best_return': round(row['best_return'], 2),
                    'best_win_rate': round(row['best_win_rate'], 2),
                    'best_profit_factor': round(row['best_profit_factor'], 2),
                    'total_sessions': row['total_sessions'],
                    'last_updated': row['updated_at']
                })
            
            return {'success': True, 'leaderboard': leaderboard}
    except Exception as e:
        return {'success': False, 'error': str(e)}

def get_user_stats(user_id):
    """获取用户统计信息"""
    try:
        with get_db() as conn:
            cursor = conn.cursor()
            
            # 获取最佳成绩
            cursor.execute('''
                SELECT * FROM user_best_scores WHERE user_id = ?
            ''', (user_id,))
            best_scores = cursor.fetchone()
            
            # 获取最近10次交易
            cursor.execute('''
                SELECT * FROM trading_sessions 
                WHERE user_id = ? 
                ORDER BY created_at DESC 
                LIMIT 10
            ''', (user_id,))
            recent_sessions = cursor.fetchall()
            
            return {
                'success': True,
                'best_scores': dict(best_scores) if best_scores else {},
                'recent_sessions': [dict(row) for row in recent_sessions]
            }
    except Exception as e:
        return {'success': False, 'error': str(e)}

# 初始化数据库
if __name__ == '__main__':
    init_db()
    print("数据库初始化完成")
