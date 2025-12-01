from flask import Flask, jsonify, send_from_directory, request, session
from flask_cors import CORS
import pandas as pd
import numpy as np
import os
import random
import database

app = Flask(__name__, static_folder='static')
app.secret_key = 'your-secret-key-change-this-in-production'
CORS(app, supports_credentials=True)

DATA_DIR = 'US_ET'
current_df = None
current_filename = ''

# 计算指标
def calculate_indicators(dataframe):
    # 计算 ATR (14)
    high = dataframe['high']
    low = dataframe['low']
    close = dataframe['close']
    prev_close = close.shift(1)
    
    tr1 = high - low
    tr2 = (high - prev_close).abs()
    tr3 = (low - prev_close).abs()
    
    tr = pd.concat([tr1, tr2, tr3], axis=1).max(axis=1)
    dataframe['ATR'] = tr.rolling(window=14).mean()
    
    # 计算 VWAP (每日重置)
    # VWAP = Sum(Price * Volume) / Sum(Volume)
    dataframe['typical_price'] = (dataframe['high'] + dataframe['low'] + dataframe['close']) / 3
    dataframe['pv'] = dataframe['typical_price'] * dataframe['volume']
    
    # 按日期分组计算累积值
    dataframe['date'] = dataframe.index.date
    dataframe['cum_pv'] = dataframe.groupby('date')['pv'].cumsum()
    dataframe['cum_vol'] = dataframe.groupby('date')['volume'].cumsum()
    dataframe['VWAP'] = dataframe['cum_pv'] / dataframe['cum_vol']
    
    # 计算常用均线
    dataframe['EMA9'] = dataframe['close'].ewm(span=9, adjust=False).mean()
    dataframe['EMA20'] = dataframe['close'].ewm(span=20, adjust=False).mean()
    dataframe['SMA50'] = dataframe['close'].rolling(window=50).mean()
    dataframe['SMA200'] = dataframe['close'].rolling(window=200).mean()

    return dataframe

def load_dataset(filename):
    global current_df, current_filename
    if filename == current_filename and current_df is not None:
        return True

    filepath = os.path.join(DATA_DIR, filename)
    if not os.path.exists(filepath):
        return False

    print(f"Loading dataset: {filename}...")
    try:
        df = pd.read_csv(filepath, parse_dates=['timestamp'])
        df.sort_values('timestamp', inplace=True)
        df.set_index('timestamp', inplace=True)
        df = calculate_indicators(df)
        current_df = df
        current_filename = filename
        print("Dataset loaded successfully.")
        return True
    except Exception as e:
        print(f"Error loading dataset: {e}")
        return False

# Initial load (optional, or load first available)
# default_file = 'TQQQ_US_Min_1_20240101_to_20251020.csv'
# load_dataset(default_file)

@app.route('/')
def index():
    return send_from_directory('static', 'index.html')

@app.route('/<path:path>')
def send_static(path):
    return send_from_directory('static', path)

@app.route('/api/datasets')
def get_datasets():
    files = [f for f in os.listdir(DATA_DIR) if f.endswith('.csv')]
    files.sort()
    return jsonify({'datasets': files, 'current': current_filename})

@app.route('/api/preload_dataset')
def preload_dataset():
    """预加载数据集，返回可用日期列表（用于前端缓存）"""
    filename = request.args.get('filename')
    if not filename:
        return jsonify({'error': 'Filename is required'}), 400
    
    filepath = os.path.join(DATA_DIR, filename)
    if not os.path.exists(filepath):
        return jsonify({'error': 'File not found'}), 404
    
    try:
        # 只读取时间戳列来获取可用日期
        df = pd.read_csv(filepath, usecols=['timestamp'], parse_dates=['timestamp'])
        unique_dates = df['timestamp'].dt.date.unique()
        dates_list = sorted([str(d) for d in unique_dates])
        
        return jsonify({
            'success': True,
            'filename': filename,
            'dates': dates_list,
            'total_days': len(dates_list)
        })
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/select_dataset')
def select_dataset():
    filename = request.args.get('filename')
    if not filename:
        return jsonify({'error': 'Filename is required'}), 400
    
    if load_dataset(filename):
        return jsonify({'success': True, 'filename': filename})
    else:
        return jsonify({'error': 'Failed to load dataset'}), 404

def resample_data(day_data, timeframe='1min'):
    """重采样数据到指定时间周期"""
    if timeframe == '1min':
        return day_data
    
    # 定义重采样规则
    resample_rule = {
        '2min': '2T',
        '5min': '5T',
        '15min': '15T'
    }.get(timeframe, '1T')
    
    # OHLCV 重采样
    resampled = pd.DataFrame()
    resampled['open'] = day_data['open'].resample(resample_rule).first()
    resampled['high'] = day_data['high'].resample(resample_rule).max()
    resampled['low'] = day_data['low'].resample(resample_rule).min()
    resampled['close'] = day_data['close'].resample(resample_rule).last()
    resampled['volume'] = day_data['volume'].resample(resample_rule).sum()
    
    # 重新计算指标
    resampled = calculate_indicators(resampled)
    
    return resampled.dropna(subset=['open', 'high', 'low', 'close'])

@app.route('/api/random_day')
def get_random_day_data():
    global current_df
    
    if current_df is None:
        # Try to load a default if none loaded
        files = [f for f in os.listdir(DATA_DIR) if f.endswith('.csv')]
        if files:
            load_dataset(files[0])
        else:
            return jsonify({'error': 'No datasets available'})

    if current_df is None:
         return jsonify({'error': 'No dataset loaded'})

    # 获取时间周期参数
    timeframe = request.args.get('timeframe', '1min')

    # 获取所有唯一的日期
    unique_dates = current_df.index.date
    unique_dates = sorted(list(set(unique_dates)))
    
    # 随机选择一天
    random_date = random.choice(unique_dates)
    date_str = random_date.strftime('%Y-%m-%d')
    
    # 过滤该日期的数据 (09:30 - 15:59)
    day_data = current_df[current_df.index.date == random_date].copy()
    day_data = day_data.between_time('09:30', '15:59')
    
    if day_data.empty:
        return jsonify({'error': 'No data for this date', 'date': date_str})
    
    # 根据时间周期重采样
    day_data = resample_data(day_data, timeframe)
    
    if day_data.empty:
        return jsonify({'error': 'No data after resampling', 'date': date_str})
    
    # 构造返回数据
    result = {
        'date': date_str,
        'timeframe': timeframe,
        'timestamp': day_data.index.strftime('%Y-%m-%d %H:%M:%S').tolist(),
        'open': day_data['open'].tolist(),
        'high': day_data['high'].tolist(),
        'low': day_data['low'].tolist(),
        'close': day_data['close'].tolist(),
        'volume': day_data['volume'].tolist(),
        'vwap': day_data['VWAP'].fillna(0).tolist(),
        'atr': day_data['ATR'].fillna(0).tolist(),
        'ema9': day_data['EMA9'].fillna(0).tolist(),
        'ema20': day_data['EMA20'].fillna(0).tolist(),
        'sma50': day_data['SMA50'].fillna(0).tolist(),
        'sma200': day_data['SMA200'].fillna(0).tolist()
    }
    
    return jsonify(result)

# ==================== 用户系统 API ====================

@app.route('/api/register', methods=['POST'])
def register():
    """用户注册"""
    data = request.json
    username = data.get('username', '').strip()
    password = data.get('password', '').strip()
    email = data.get('email', '').strip()
    
    if not username or not password:
        return jsonify({'success': False, 'error': '用户名和密码不能为空'})
    
    if len(username) < 3 or len(username) > 20:
        return jsonify({'success': False, 'error': '用户名长度必须在3-20个字符之间'})
    
    if len(password) < 6:
        return jsonify({'success': False, 'error': '密码长度至少6个字符'})
    
    result = database.register_user(username, password, email)
    
    if result['success']:
        session['user_id'] = result['user_id']
        session['username'] = result['username']
    
    return jsonify(result)

@app.route('/api/login', methods=['POST'])
def login():
    """用户登录"""
    data = request.json
    username = data.get('username', '').strip()
    password = data.get('password', '').strip()
    
    if not username or not password:
        return jsonify({'success': False, 'error': '用户名和密码不能为空'})
    
    result = database.login_user(username, password)
    
    if result['success']:
        session['user_id'] = result['user_id']
        session['username'] = result['username']
    
    return jsonify(result)

@app.route('/api/logout', methods=['POST'])
def logout():
    """用户登出"""
    session.clear()
    return jsonify({'success': True})

@app.route('/api/current_user', methods=['GET'])
def current_user():
    """获取当前登录用户"""
    if 'user_id' in session:
        return jsonify({
            'success': True,
            'logged_in': True,
            'user_id': session['user_id'],
            'username': session['username']
        })
    else:
        return jsonify({
            'success': True,
            'logged_in': False
        })

@app.route('/api/save_session', methods=['POST'])
def save_session():
    """保存交易记录"""
    if 'user_id' not in session:
        return jsonify({'success': False, 'error': '请先登录'})
    
    data = request.json
    result = database.save_trading_session(session['user_id'], data)
    return jsonify(result)

@app.route('/api/leaderboard', methods=['GET'])
def leaderboard():
    """获取排行榜"""
    metric = request.args.get('metric', 'total_return')
    limit = int(request.args.get('limit', 100))
    
    result = database.get_leaderboard(metric, limit)
    return jsonify(result)

@app.route('/api/user_stats', methods=['GET'])
def user_stats():
    """获取用户统计"""
    if 'user_id' not in session:
        return jsonify({'success': False, 'error': '请先登录'})
    
    result = database.get_user_stats(session['user_id'])
    return jsonify(result)

if __name__ == '__main__':
    # 初始化数据库
    database.init_db()
    print("数据库初始化完成")
    app.run(debug=True, port=8000)
