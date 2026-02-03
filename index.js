import express from 'express'
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason,
} from '@whiskeysockets/baileys'
import qrcode from 'qrcode-terminal'
import qrImage from 'qr-image'
import fs from 'fs'
import path from 'path'
import P from 'pino'
import { fileURLToPath } from 'url'
import { dirname } from 'path'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const app = express()
app.use(express.json())
app.use(express.urlencoded({ extended: true }))

// متغيرات عامة لتخزين حالة الاتصاfل
let bailey = {
  sock: null,
  saveCreds: null,
  name: 'whatsapp_bot',
}
let currentQRString = null

async function startWhatsApp() {
  const authFolder = `./${bailey.name}_auth`
  if (!fs.existsSync(authFolder)) fs.mkdirSync(authFolder)

  const { state, saveCreds } = await useMultiFileAuthState(authFolder)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(
        state.keys,
        P().child({ level: 'silent' }),
      ),
    },
    printQRInTerminal: false, // لأننا سنتعامل مع QR بأنفسنا
    browser: ['Baileys', 'Chrome', '1.0.0'],
    logger: P({ level: 'silent' }),
  })

  sock.ev.on('creds.update', saveCreds)
  bailey.sock = sock
  bailey.saveCreds = saveCreds

  sock.ev.on('connection.update', (update) => {
    const { connection, qr, lastDisconnect } = update

    if (qr) {
      currentQRString = qr
      console.log('📱 امسح هذا الكود من تطبيق واتساب 👇')
      qrcode.generate(qr, { small: true })

      const qr_png = qrImage.image(qr, { type: 'png' })
      const qrPath = path.join(__dirname, 'qr.png')
      qr_png.pipe(fs.createWriteStream(qrPath))
    }

    if (connection === 'open') {
      console.log('✅ تم الاتصال بنجاح مع واتساب!')
    }

    if (connection === 'close') {
      const err = lastDisconnect?.error
      const statusCode = err?.output?.statusCode
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut

      console.log('❌ تم قطع الاتصال:', statusCode)

      if (shouldReconnect) {
        console.log('🔁 إعادة الاتصال...')
        startWhatsApp()
      } else {
        console.log(
          '🧹 تم تسجيل الخروج نهائيًا. احذف مجلد الجلسة وأعد التشغيل.',
        )
      }
    }
  })
}

startWhatsApp()

app.get('/api/qr', (req, res) => {
  const qrPath = path.join(__dirname, 'qr.png')
  if (fs.existsSync(qrPath)) {
    res.sendFile(qrPath)
  } else {
    res.status(404).json({ message: 'لم يتم توليد QR بعد.' })
  }
})

app.post('/api/whatsapp', async (req, res) => {
  if (!bailey.sock) {
    return res.status(503).json({ message: 'الاتصال غير جاهز بعد.' })
  }

  try {
    let { phoneNumber, message } = req.body
    if (!phoneNumber || !message)
      return res
        .status(400)
        .json({ message: 'يرجى إدخال رقم الهاتف والنص المطلوب.' })

    phoneNumber = phoneNumber.replace(/[+\-\s()]/g, '')
    if (phoneNumber.length > 3 && phoneNumber[3] === '0') {
      phoneNumber = phoneNumber.slice(0, 3) + phoneNumber.slice(4)
    }

    const isOnWhatsApp = await bailey.sock.onWhatsApp(phoneNumber)
    if (!isOnWhatsApp || isOnWhatsApp.length === 0)
      return res.status(404).json({ message: 'الرقم غير موجود على واتساب.' })

    await bailey.sock.sendMessage(`${phoneNumber}@s.whatsapp.net`, {
      text: message,
    })

    res.status(200).json({ message: '✅ تم إرسال الرسالة بنجاح.' })
  } catch (error) {
    console.error(error)
    res
      .status(500)
      .json({ message: 'حدث خطأ أثناء الإرسال.', error: String(error) })
  }
})

app.post('/api/whatsappgroup', async (req, res) => {
  if (!bailey.sock) {
    return res.status(503).json({ message: 'الاتصال غير جاهز بعد.' })
  }

  try {
    const { groupId, message, imageUrl } = req.body
    let sentMsg = null

    if (!groupId) return res.status(400).json({ message: 'معرف القروب مطلوب.' })

    if (imageUrl) {
      sentMsg = await bailey.sock.sendMessage(groupId, {
        image: { url: imageUrl },
        caption: message || '',
      })
    } else {
      if (!message) return res.status(400).json({ message: 'النص مطلوب.' })

      sentMsg = await bailey.sock.sendMessage(groupId, {
        text: message,
      })
    }

    res.status(200).json({
      message: '✅ تم إرسال الرسالة والرد عليها بنجاح.',
      data: sentMsg,
    })
  } catch (error) {
    console.error('Error details:', error)
    res.status(500).json({
      message: 'حدث خطأ أثناء إرسال الرسالة للقروب.',
      error: String(error),
    })
  }
})

app.get('/api/whatsapp/groups', async (req, res) => {
  if (!bailey.sock) {
    return res.status(503).json({ message: 'الاتصال غير جاهز بعد.' })
  }

  try {
    // الحصول على كل القروبات المشاركة
    const groups = await bailey.sock.groupFetchAllParticipating()

    // تحويل القروبات إلى Array بدل object
    const groupList = Object.values(groups).map((group) => ({
      id: group.id,
      name: group.subject,
      participantsCount: group.participants?.length || 0,
    }))

    res.status(200).json({
      message: '📋 قائمة المجموعات',
      groups: groupList,
    })
  } catch (error) {
    console.error(error)
    res.status(500).json({
      message: 'حدث خطأ أثناء جلب القروبات.',
      error: String(error),
    })
  }
})

// تشغيل السيرفر
const PORT = 3030
app.listen(PORT, () => {
  console.log(`🚀 السيرفر يعمل على المنفذ ${PORT}`)
})
