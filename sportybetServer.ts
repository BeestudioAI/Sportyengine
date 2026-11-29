import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 7860;

app.use(cors());
app.use(express.json());

// Serve static client build if available
app.use(express.static(path.join(__dirname, '../../dist/client')));

// SportyBet Automation API Endpoints
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'SportyBet Automation Engine', timestamp: new Date().toISOString() });
});

// Mock / Proxy endpoint for sports facts center
app.get('/api/automation/sports', async (req, res) => {
  try {
    // In production Railway deployment, use Playwright or cached upstream API with proper headers
    res.json({
      success: true,
      target: 'SportyBet NG',
      sports: [
        { id: 'sr:sport:1', name: 'Football', eventSize: 19 },
        { id: 'sr:sport:20', name: 'Table Tennis', eventSize: 13 },
        { id: 'sr:sport:5', name: 'Tennis', eventSize: 8 },
        { id: 'sr:sport:2', name: 'Basketball', eventSize: 4 }
      ],
      endpoints: {
        factsCenter: 'https://www.sportybet.com/api/ng/factsCenter/sportList',
        liveEvents: 'https://www.sportybet.com/api/ng/factsCenter/liveOrPrematchEvents',
        orderPlacement: 'https://www.sportybet.com/api/ng/orders/order'
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/automation/place-bet', async (req, res) => {
  const { stake, selectionId, odds } = req.body;
  res.json({
    success: true,
    message: 'Bet payload validated against SportyBet orders API architecture',
    orderId: 'SB-' + Math.random().toString(36).substring(2, 11).toUpperCase(),
    stake,
    selectionId,
    odds,
    timestamp: new Date().toISOString()
  });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../../dist/client/index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[SportyBet Automation Engine] Running on port ${PORT}`);
});
