import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const options = { auth: { persistSession: false, autoRefreshToken: false } };

// Main client: used for database queries and file storage
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY,
  options
);

// Fresh client for each sign up or login, so no session is shared
function createAuthClient() {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_KEY,
    options
  );
}

const BUCKET = 'receipts';

// Create the private receipts bucket if it does not exist yet
async function ensureBucket() {
  const { error } = await supabase.storage.createBucket(BUCKET, { public: false });
  if (error && !/already exists/i.test(error.message)) {
    console.log('Could not create the receipts bucket: ' + error.message);
  }
}
ensureBucket();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'frontend'), {
  etag: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store');
  }
}));

// Middleware: checks that the user is logged in
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) return res.status(401).json({ error: 'Not logged in' });

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  req.user = data.user;
  next();
}

// Middleware: reads one optional file called "receipt" (max 2MB)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 }
});

function receiptUpload(req, res, next) {
  upload.single('receipt')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Receipt must be 2MB or smaller' });
      }
      return res.status(400).json({ error: 'Could not read the uploaded file' });
    }
    next();
  });
}

// Looks at the first bytes of the file to check it really is a JPG, PNG or PDF
function detectFileType(buf) {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', type: 'image/jpeg' };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', type: 'image/png' };
  }
  if (buf.slice(0, 4).toString('latin1') === '%PDF') {
    return { ext: 'pdf', type: 'application/pdf' };
  }
  return null;
}

// Saves the file in Supabase Storage. Returns { path } or { error }
async function saveReceipt(file, userId) {
  const info = detectFileType(file.buffer);
  if (!info) return { error: 'Receipt must be a JPG, PNG or PDF file' };

  const filePath = userId + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + info.ext;

  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(filePath, file.buffer, { contentType: info.type });

  if (error) {
    console.log('Receipt upload failed: ' + error.message);
    return { error: 'Could not save the receipt. Please try again.' };
  }
  return { path: filePath };
}

async function removeReceipt(filePath) {
  if (!filePath) return;
  await supabase.storage.from(BUCKET).remove([filePath]);
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

// ---------- AUTH ----------
app.post('/api/auth/signup', async (req, res) => {
  const { fullName, phone, email, password } = req.body;

  const name = (fullName || '').trim();
  const phoneClean = (phone || '').trim().replace(/[\s-]/g, '');

  if (name.length < 2 || name.length > 60) {
    return res.status(400).json({ error: 'Full name is required (2 to 60 characters)' });
  }
  if (!/^\+?[0-9]{7,15}$/.test(phoneClean)) {
    return res.status(400).json({ error: 'Enter a valid phone number (7 to 15 digits, can start with +)' });
  }
  if (!email || !password || password.length < 6) {
    return res.status(400).json({ error: 'Email and a password of at least 6 characters are required' });
  }

  const client = createAuthClient();
  const { data, error } = await client.auth.signUp({
    email: email,
    password: password,
    options: { data: { full_name: name, phone: phoneClean } }
  });
  if (error) return res.status(400).json({ error: error.message });

  // Create the default categories for the new user
  const defaults = ['Food', 'Transport', 'Data', 'Rent', 'Other'].map((n) => {
    return { user_id: data.user.id, name: n };
  });
  const { error: catError } = await supabase.from('categories').insert(defaults);
  if (catError) console.log('Could not create default categories: ' + catError.message);

  res.status(201).json({ message: 'Account created. You can now log in.' });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  const client = createAuthClient();
  const { data, error } = await client.auth.signInWithPassword({ email: email, password: password });
  if (error) return res.status(401).json({ error: 'Invalid email or password' });

  res.json({ token: data.session.access_token, email: data.user.email });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({
    id: req.user.id,
    email: req.user.email,
    fullName: req.user.user_metadata.full_name,
    phone: req.user.user_metadata.phone
  });
});

// ---------- CATEGORIES ----------
app.get('/api/categories', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('categories')
    .select('id, name')
    .eq('user_id', req.user.id)
    .order('name');

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post('/api/categories', requireAuth, async (req, res) => {
  const name = (req.body.name || '').trim();

  if (!name || name.length > 30) {
    return res.status(400).json({ error: 'Category name is required (max 30 characters)' });
  }

  const { data, error } = await supabase
    .from('categories')
    .insert({ user_id: req.user.id, name: name })
    .select('id, name')
    .single();

  if (error) {
    if (error.code === '23505') {
      return res.status(400).json({ error: 'You already have a category with that name' });
    }
    return res.status(500).json({ error: error.message });
  }
  res.status(201).json(data);
});

app.patch('/api/categories/:id', requireAuth, async (req, res) => {
  const name = (req.body.name || '').trim();

  if (!name || name.length > 30) {
    return res.status(400).json({ error: 'Category name is required (max 30 characters)' });
  }

  const { data, error } = await supabase
    .from('categories')
    .update({ name: name })
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select('id, name');

  if (error) {
    if (error.code === '23505') {
      return res.status(400).json({ error: 'You already have a category with that name' });
    }
    return res.status(500).json({ error: error.message });
  }
  if (data.length === 0) return res.status(404).json({ error: 'Category not found' });
  res.json(data[0]);
});

app.delete('/api/categories/:id', requireAuth, async (req, res) => {
  // A category cannot be deleted while expenses still use it
  const { count, error: countError } = await supabase
    .from('expenses')
    .select('id', { count: 'exact', head: true })
    .eq('category_id', req.params.id)
    .eq('user_id', req.user.id);

  if (countError) return res.status(500).json({ error: countError.message });
  if (count > 0) {
    return res.status(400).json({ error: 'This category still has expenses. Move or delete them first.' });
  }

  const { data, error } = await supabase
    .from('categories')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select('id');

  if (error) return res.status(500).json({ error: error.message });
  if (data.length === 0) return res.status(404).json({ error: 'Category not found' });
  res.json({ message: 'Category deleted' });
});

// ---------- EXPENSES ----------

// Checks the inputs. Returns { error } or { values }
async function validateExpense(body, userId) {
  const amount = Number(body.amount);
  if (body.amount === '' || body.amount === null || body.amount === undefined || !Number.isFinite(amount) || amount <= 0) {
    return { error: 'Amount must be a number above 0' };
  }
  if (amount > 1000000000) {
    return { error: 'Amount is too large' };
  }

  const type = String(body.type || '');
  if (type !== 'income' && type !== 'expense') {
    return { error: 'Type must be Income or Expense' };
  }

  const date = String(body.expense_date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date).getTime())) {
    return { error: 'Date is not valid' };
  }
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (date > tomorrow) {
    return { error: 'Date cannot be in the future' };
  }
  if (date < '2000-01-01') {
    return { error: 'Date is too old' };
  }

  const description = String(body.description || '').trim();
  if (description.length > 100) {
    return { error: 'Description can be at most 100 characters' };
  }

  const categoryId = Number(body.category_id);
  if (!Number.isInteger(categoryId)) {
    return { error: 'Please choose a category' };
  }
  const { data: cat } = await supabase
    .from('categories')
    .select('id')
    .eq('id', categoryId)
    .eq('user_id', userId)
    .maybeSingle();
  if (!cat) {
    return { error: 'That category does not exist' };
  }

  return {
    values: {
      amount: Math.round(amount * 100) / 100,
      type: type,
      expense_date: date,
      description: description,
      category_id: categoryId
    }
  };
}

// Adds the month, category, type and search filters to a query
function applyFilters(query, req) {
  const { month, category, search, type } = req.query;

  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const year = Number(month.slice(0, 4));
    const mon = Number(month.slice(5, 7));
    const start = month + '-01';
    const end = new Date(Date.UTC(year, mon, 1)).toISOString().slice(0, 10);
    query = query.gte('expense_date', start).lt('expense_date', end);
  }
  if (category && Number.isInteger(Number(category))) {
    query = query.eq('category_id', Number(category));
  }
  if (type === 'income' || type === 'expense') {
    query = query.eq('type', type);
  }
  if (search) {
    query = query.ilike('description', '%' + search + '%');
  }
  return query;
}

// Create (form with optional receipt file)
app.post('/api/expenses', requireAuth, receiptUpload, async (req, res) => {
  const result = await validateExpense(req.body, req.user.id);
  if (result.error) return res.status(400).json({ error: result.error });

  const row = Object.assign({ user_id: req.user.id }, result.values);

  if (req.file) {
    const saved = await saveReceipt(req.file, req.user.id);
    if (saved.error) return res.status(400).json({ error: saved.error });
    row.receipt_url = saved.path;
  }

  const { data, error } = await supabase
    .from('expenses')
    .insert(row)
    .select('id')
    .single();

  if (error) {
    await removeReceipt(row.receipt_url);
    return res.status(500).json({ error: error.message });
  }
  res.status(201).json(data);
});

// Read (newest first), with optional ?month=2026-12&category=3&type=income&search=rice
app.get('/api/expenses', requireAuth, async (req, res) => {
  let query = supabase
    .from('expenses')
    .select('id, amount, type, expense_date, description, receipt_url, category_id, categories(name)')
    .eq('user_id', req.user.id)
    .order('expense_date', { ascending: false })
    .order('created_at', { ascending: false });

  query = applyFilters(query, req);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  // Turn each saved receipt path into a temporary link (valid for 1 hour)
  const paths = data.filter((row) => row.receipt_url).map((row) => row.receipt_url);
  const urlMap = {};
  if (paths.length > 0) {
    const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrls(paths, 3600);
    if (signed) {
      signed.forEach((item) => {
        if (item.signedUrl) urlMap[item.path] = item.signedUrl;
      });
    }
  }

  const rows = data.map((row) => {
    return Object.assign({}, row, {
      receipt_url: row.receipt_url ? (urlMap[row.receipt_url] || null) : null
    });
  });

  res.json(rows);
});

// Totals for the dashboard cards (uses the same filters)
app.get('/api/summary', requireAuth, async (req, res) => {
  let query = supabase
    .from('expenses')
    .select('amount, type, categories(name)')
    .eq('user_id', req.user.id);

  query = applyFilters(query, req);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  let totalSpent = 0;
  let totalIncome = 0;
  let expenseCount = 0;
  const byCategory = {};

  data.forEach((row) => {
    const amount = Number(row.amount);
    if (row.type === 'income') {
      totalIncome += amount;
    } else {
      totalSpent += amount;
      expenseCount += 1;
      const name = row.categories ? row.categories.name : 'Unknown';
      byCategory[name] = (byCategory[name] || 0) + amount;
    }
  });

  let biggest = null;
  Object.keys(byCategory).forEach((name) => {
    if (!biggest || byCategory[name] > biggest.amount) {
      biggest = { name: name, amount: Math.round(byCategory[name] * 100) / 100 };
    }
  });

  res.json({
    totalSpent: Math.round(totalSpent * 100) / 100,
    totalIncome: Math.round(totalIncome * 100) / 100,
    balance: Math.round((totalIncome - totalSpent) * 100) / 100,
    expenseCount: expenseCount,
    biggestCategory: biggest
  });
});

// Update (a new receipt file replaces the old one)
app.patch('/api/expenses/:id', requireAuth, receiptUpload, async (req, res) => {
  const result = await validateExpense(req.body, req.user.id);
  if (result.error) return res.status(400).json({ error: result.error });

  const { data: existing, error: findError } = await supabase
    .from('expenses')
    .select('id, receipt_url')
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .maybeSingle();

  if (findError) return res.status(500).json({ error: findError.message });
  if (!existing) return res.status(404).json({ error: 'Expense not found' });

  const values = Object.assign({}, result.values);
  let newPath = null;

  if (req.file) {
    const saved = await saveReceipt(req.file, req.user.id);
    if (saved.error) return res.status(400).json({ error: saved.error });
    newPath = saved.path;
    values.receipt_url = newPath;
  }

  const { error } = await supabase
    .from('expenses')
    .update(values)
    .eq('id', req.params.id)
    .eq('user_id', req.user.id);

  if (error) {
    await removeReceipt(newPath);
    return res.status(500).json({ error: error.message });
  }

  if (newPath && existing.receipt_url) {
    await removeReceipt(existing.receipt_url);
  }

  res.json({ message: 'Expense updated' });
});

// Delete (also removes the receipt file)
app.delete('/api/expenses/:id', requireAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('expenses')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .select('id, receipt_url');

  if (error) return res.status(500).json({ error: error.message });
  if (data.length === 0) return res.status(404).json({ error: 'Expense not found' });

  await removeReceipt(data[0].receipt_url);
  res.json({ message: 'Expense deleted' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => 
  console.log('Server running on port ' + PORT));
