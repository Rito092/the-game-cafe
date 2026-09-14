import "./App.css";
import { useState, useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { db } from "./firebase";
import {
    collection,
    addDoc,
    getDocs,
    updateDoc,
    deleteDoc,
    doc,
    serverTimestamp,
    query,
    orderBy,
    onSnapshot,
} from "firebase/firestore";
import logo from "./assets/menu/logo.png";
import {
    getOrCreateActiveSession,
    closeSessionIfNoActiveOrders,
} from "./services/sessionService";
function Home({ user, onLogout }) {
    const [cart, setCart] = useState([]);
    const [orders, setOrders] = useState([]);
    const [menu, setMenu] = useState([]);
    const [tableNumber, setTableNumber] = useState("");
    const [searchTable, setSearchTable] = useState("");
    const [showDailyReport, setShowDailyReport] = useState(false);
    const [reportPeriod, setReportPeriod] = useState("day");
    const [newOrderNotifications, setNewOrderNotifications] = useState([]);
    const [audioEnabled, setAudioEnabled] = useState(false);
    const audioEnabledRef = useRef(false);
    const audioContextRef = useRef(null);
    const initializedOrderListenerRef = useRef(false);
    const notifiedOrderIdsRef = useRef(new Set());

    const unlockNotificationAudio = () => {
        try {
            const AudioContext = window.AudioContext || window.webkitAudioContext;
            if (AudioContext && !audioContextRef.current) {
                audioContextRef.current = new AudioContext();
            }
            if (audioContextRef.current?.state === "suspended") {
                audioContextRef.current.resume();
            }
            audioEnabledRef.current = true;
            setAudioEnabled(true);
        } catch (error) {
            console.error("Notification audio unlock error:", error);
        }
    };

    const playNewOrderNotification = async () => {
    try {
        const AudioContext =
            window.AudioContext || window.webkitAudioContext;

        if (!AudioContext) {
            console.error("Web Audio API ไม่รองรับใน browser นี้");
            return;
        }

        // สร้าง AudioContext หากยังไม่มี
        if (!audioContextRef.current) {
            audioContextRef.current = new AudioContext();
        }

        const ctx = audioContextRef.current;

        // ปลดล็อกเสียงก่อนเล่น
        if (ctx.state === "suspended") {
            await ctx.resume();
        }

        const now = ctx.currentTime;

        // เสียงกระดิ่งหลัก
        const bellNotes = [
            { frequency: 880, volume: 0.9 },
            { frequency: 1320, volume: 0.6 },
            { frequency: 1760, volume: 0.35 },
            { frequency: 2640, volume: 0.18 },
        ];

        bellNotes.forEach(({ frequency, volume }) => {
            const oscillator = ctx.createOscillator();
            const gain = ctx.createGain();

            oscillator.type = "sine";
            oscillator.frequency.setValueAtTime(frequency, now);

            gain.gain.setValueAtTime(0.0001, now);

            // ดังขึ้นทันที
            gain.gain.exponentialRampToValueAtTime(
                volume,
                now + 0.03
            );

            // ค่อย ๆ ก้องและเบาลงประมาณ 5 วินาที
            gain.gain.exponentialRampToValueAtTime(
                0.0001,
                now + 5
            );

            oscillator.connect(gain);
            gain.connect(ctx.destination);

            oscillator.start(now);
            oscillator.stop(now + 5);
        });

        // เสียงสะท้อนของกระดิ่ง
        const echoTime = now + 0.18;

        const echoNotes = [
            { frequency: 1174.66, volume: 0.45 },
            { frequency: 1760, volume: 0.25 },
            { frequency: 2349.32, volume: 0.12 },
        ];

        echoNotes.forEach(({ frequency, volume }) => {
            const oscillator = ctx.createOscillator();
            const gain = ctx.createGain();

            oscillator.type = "sine";
            oscillator.frequency.setValueAtTime(
                frequency,
                echoTime
            );

            gain.gain.setValueAtTime(0.0001, echoTime);

            gain.gain.exponentialRampToValueAtTime(
                volume,
                echoTime + 0.02
            );

            gain.gain.exponentialRampToValueAtTime(
                0.0001,
                echoTime + 4.7
            );

            oscillator.connect(gain);
            gain.connect(ctx.destination);

            oscillator.start(echoTime);
            oscillator.stop(echoTime + 4.7);
        });

        // เสียงพูดแจ้งเตือน
        if ("speechSynthesis" in window) {
            window.speechSynthesis.cancel();

            const utterance =
                new SpeechSynthesisUtterance("มีออเดอร์ใหม่");

            utterance.lang = "th-TH";
            utterance.rate = 0.95;
            utterance.volume = 1;

            window.speechSynthesis.speak(utterance);
        }
    } catch (error) {
        console.error(
            "New order notification sound error:",
            error
        );
    }
};

    const closeNewOrderPopup = () => setNewOrderNotifications([]);
    const addToCart = (item) => {
        setCart((prev) => {
            const existingItem = prev.find((cartItem) => cartItem.id === item.id);

            if (existingItem) {
                return prev.map((cartItem) =>
                    cartItem.id === item.id
                        ? { ...cartItem, qty: cartItem.qty + 1 }
                        : cartItem
                );
            }

            return [...prev, { ...item, qty: 1 }];
        });
    };

    const removeFromCart = (id) => {
        setCart((prev) =>
            prev
                .map((item) =>
                    item.id === id
                        ? { ...item, qty: item.qty - 1 }
                        : item
                )
                .filter((item) => item.qty > 0)
        );
    };

    const total = cart.reduce(
        (sum, item) => sum + Number(item.price || 0) * item.qty,
        0
    );

    const totalSales = orders.reduce(
        (sum, order) => sum + Number(order.total || 0),
        0
    );

    const pendingOrders = orders.filter(
        (o) => o.status === "กำลังทำ"
    ).length;


    const servedOrders = orders.filter(
        (o) => o.status === "เสิร์ฟแล้ว"
    ).length;
    const getDateKey = (timestamp) => {
    if (!timestamp) return "ไม่ทราบวันที่";
    const date = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
    return date.toLocaleDateString("th-TH", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    });
};

// Asia/Bangkok = UTC+7 คงที่ (ไม่มี DST) ใช้ shift เวลาแทน timeZone API
// เพื่อให้ตัด "วันที่ตามเวลาไทย" ถูกต้องไม่ว่าจะรันบนเครื่อง client/server timezone ใด
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

const toOrderDate = (timestamp) =>
    timestamp?.toDate ? timestamp.toDate() : new Date(timestamp);

const toBangkokDayKey = (date) => {
    const shifted = new Date(date.getTime() + BANGKOK_OFFSET_MS);
    return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
};

const nowShifted = new Date(Date.now() + BANGKOK_OFFSET_MS);
const todayKey = Date.UTC(nowShifted.getUTCFullYear(), nowShifted.getUTCMonth(), nowShifted.getUTCDate());
const weekStartKey = todayKey - nowShifted.getUTCDay() * 86400000; // เริ่มสัปดาห์วันอาทิตย์
const monthStartKey = Date.UTC(nowShifted.getUTCFullYear(), nowShifted.getUTCMonth(), 1);

const today = nowShifted.toLocaleDateString("th-TH", { timeZone: "UTC" });

// ข้อ 2, 8: นับเฉพาะออเดอร์ที่ paymentStatus === "paid" เท่านั้น
const paidOrders = orders.filter((order) => order.paymentStatus === "paid");

const dayOrders = paidOrders.filter((order) => {
    if (!order.createdAt) return false;
    return toBangkokDayKey(toOrderDate(order.createdAt)) === todayKey;
});

const weekOrders = paidOrders.filter((order) => {
    if (!order.createdAt) return false;
    const key = toBangkokDayKey(toOrderDate(order.createdAt));
    return key >= weekStartKey && key <= todayKey;
});

const monthOrders = paidOrders.filter((order) => {
    if (!order.createdAt) return false;
    const key = toBangkokDayKey(toOrderDate(order.createdAt));
    return key >= monthStartKey && key <= todayKey;
});

const reportOrdersMap = { day: dayOrders, week: weekOrders, month: monthOrders };
const currentReportOrders = reportOrdersMap[reportPeriod] || dayOrders;

const currentReportSales = currentReportOrders.reduce(
    (sum, order) => sum + Number(order.total || 0),
    0
);

// ข้อ 5-7: สรุปสินค้าที่ขาย รวมทุก Order ในช่วงเวลา โดยรวมตามชื่อเมนู
// ไม่แยกตาม size/sauce/sweetness/ice, qty อ่านจาก item.qty ถ้าไม่มีถือเป็น 1
const itemSummaryMap = {};
currentReportOrders.forEach((order) => {
    (order.items || []).forEach((item) => {
        const name = item.name || "ไม่ทราบชื่อสินค้า";
        const qty = item.qty != null ? Number(item.qty) : 1;
        itemSummaryMap[name] = (itemSummaryMap[name] || 0) + qty;
    });
});
const itemSummaryList = Object.entries(itemSummaryMap).map(([name, qty]) => ({ name, qty }));

const reportPeriodLabels = { day: "รายวัน", week: "รายสัปดาห์", month: "รายเดือน" };
    const fetchMenu = async () => {
        try {
            const querySnapshot = await getDocs(
                collection(db, "menu")
            );

            const menuList = [];

            querySnapshot.forEach((doc) => {
                menuList.push({
                    id: doc.id,
                    ...doc.data(),
                });
            });

            setMenu(menuList);
        } catch (error) {
            console.error(error);
        }
    };

    const fetchOrders = async () => {
        try {
            const q = query(
                collection(db, "orders"),
                orderBy("createdAt", "desc")
            );

            const querySnapshot = await getDocs(q);

            const orderList = [];

            querySnapshot.forEach((doc) => {
                orderList.push({
                    id: doc.id,
                    ...doc.data(),
                });
            });

            setOrders(orderList);
        } catch (error) {
            console.error(error);
        }
    };

    const saveOrder = async () => {
        if (!tableNumber) {
            alert("กรุณากรอกเลขโต๊ะ");
            return;
        }
        if (cart.length === 0) {
            alert("กรุณาเลือกสินค้า");
            return;
        }

        try {
            const sessionId = await getOrCreateActiveSession(tableNumber);

            await addDoc(collection(db, "orders"), {
                tableNumber: tableNumber,
                sessionId,
                items: cart,
                total: total,
                status: "กำลังทำ",
                createdAt: serverTimestamp(),
            });

            alert("บันทึกออเดอร์สำเร็จ");
            setCart([]);
            setTableNumber("");
           
        } catch (error) {
            console.error(error);
            alert("เกิดข้อผิดพลาดในการบันทึกออเดอร์");
        }
    };

    const updateOrderStatus = async (
        orderId,
        newStatus
    ) => {
        try {
            await updateDoc(
                doc(db, "orders", orderId),
                {
                    status: newStatus,
                }
            );

            if (newStatus === "เสิร์ฟแล้ว") {
                const order = orders.find((o) => o.id === orderId);

                if (order?.sessionId) {
                    await closeSessionIfNoActiveOrders(order.sessionId);
                }
            }

            fetchOrders();
        } catch (error) {
            console.error(error);
        }
    };

    const deleteOrder = async (orderId) => {
        if (!window.confirm("ลบออเดอร์นี้?")) return;

        try {
            await deleteDoc(
                doc(db, "orders", orderId)
            );

            fetchOrders();
        } catch (error) {
            console.error(error);
        }
    };

    useEffect(() => {
    fetchMenu();

    const q = query(
        collection(db, "orders"),
        orderBy("createdAt", "desc")
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
        const orderList = [];

        snapshot.forEach((doc) => {
            orderList.push({
                id: doc.id,
                ...doc.data(),
            });
        });

        setOrders(orderList);

        if (!initializedOrderListenerRef.current) {
            snapshot.docs.forEach((orderDoc) => {
                notifiedOrderIdsRef.current.add(orderDoc.id);
            });
            initializedOrderListenerRef.current = true;
            return;
        }

        const newCustomerOrders = snapshot.docChanges()
            .filter((change) => change.type === "added")
            .map((change) => ({
                id: change.doc.id,
                ...change.doc.data(),
            }))
            .filter((order) =>
                order.source === "customer" &&
                !notifiedOrderIdsRef.current.has(order.id)
            );

        if (newCustomerOrders.length === 0) return;

        newCustomerOrders.forEach((order) => {
            notifiedOrderIdsRef.current.add(order.id);
        });

        setNewOrderNotifications((prev) => {
            const merged = [...prev, ...newCustomerOrders];
            return merged.sort((a, b) => {
                const aTime = a.createdAt?.toMillis
                    ? a.createdAt.toMillis()
                    : new Date(a.createdAt || 0).getTime();
                const bTime = b.createdAt?.toMillis
                    ? b.createdAt.toMillis()
                    : new Date(b.createdAt || 0).getTime();
                return aTime - bTime;
            });
        });

        playNewOrderNotification();

        // พยายามแจ้งเสียงทันที หาก browser อนุญาต; ถ้ายังไม่ปลดล็อกเสียง ปุ่มใน popup จะปลดล็อกให้
    });

    return () => unsubscribe();
}, []);
    const filteredOrders = searchTable
        ? orders.filter(
            (order) =>
                String(order.tableNumber || "").includes(searchTable)
        )
        : orders;
    const formatDate = (timestamp) => {
        if (!timestamp) return "ไม่มีเวลา";

        if (timestamp.toDate) {
            return timestamp.toDate().toLocaleString("th-TH", {
                dateStyle: "short",
                timeStyle: "short",
            });
        }

        return new Date(timestamp).toLocaleString("th-TH", {
            dateStyle: "short",
            timeStyle: "short",
        });
    };
    return (
        <div className="container" onClick={unlockNotificationAudio}>
                {newOrderNotifications.length > 0 && (
                    <div style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(0,0,0,0.45)", display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "30px 16px", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
                        <div style={{ width: "min(560px, 100%)", maxHeight: "calc(100vh - 60px)", overflowY: "auto", background: "#fff", borderRadius: "16px", padding: "20px", boxShadow: "0 20px 50px rgba(0,0,0,0.25)" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "16px" }}>
                                <h2 style={{ margin: 0 }}>🔔 มีออเดอร์ใหม่ {newOrderNotifications.length} รายการ</h2>
                                <button className="delete-btn" onClick={closeNewOrderPopup}>ปิด</button>
                            </div>
                            {newOrderNotifications.map((order) => (
                                <div key={order.id} className="order-card" style={{ marginBottom: "14px" }}>
                                    <p><strong>โต๊ะ:</strong> {order.tableNumber || "-"}</p>
                                    <p><strong>เวลา:</strong> {formatDate(order.createdAt)}</p>
                                    <div className="order-items">
                                        {(order.items || []).map((item, index) => (
                                            <div key={index} style={{ marginBottom: "10px" }}>
                                                <div>
                                                    • {item.name}
                                                    {item.size != null && <> ({item.size})</>}
                                                    {item.sauce != null && <> {item.sauce}</>}
                                                    {item.size == null && item.sweetness && <> ({item.sweetness})</>}
                                                    {item.size == null && item.ice && <> 🧊 {item.ice}</>}
                                                    {" "}x {item.qty || 1}
                                                </div>
                                                {item.note && <div style={{ color: "#dc2626", marginLeft: "18px", fontWeight: "bold" }}>📝 {item.note}</div>}
                                            </div>
                                        ))}
                                    </div>
                                    <p style={{ marginBottom: 0 }}><strong>ราคารวม:</strong> {order.total} บาท</p>
                                </div>
                            ))}
                            {!audioEnabled && (
                                <button
                                    className="btn"
                                    onClick={() => {
                                        unlockNotificationAudio();
                                        playNewOrderNotification();
                                    }}
                                    style={{ width: "100%", marginBottom: "8px" }}
                                >
                                    🔊 เปิดเสียงแจ้งเตือน
                                </button>
                            )}
                            <button className="btn" onClick={closeNewOrderPopup} style={{ width: "100%" }}>รับทราบ</button>
                        </div>
                    </div>
                )}
            <div style={{ textAlign: "right", marginBottom: "10px" }}>
                <span>
                    เข้าสู่ระบบ: {user?.email} ({user?.role})
                </span>

                <Link
                    to="/menu-management"
                    className="btn"
                    style={{ marginLeft: "10px" }}
                >
                    จัดการเมนู
                </Link>

                <button
                    className="delete-btn"
                    onClick={onLogout}
                    style={{ marginLeft: "10px" }}
                >
                    Logout
                </button>
            </div>
            <div className="logo-header">
                <img
                    src={logo}
                    alt="The Game Cafe"
                    className="logo"
                />

                <div>
                    <h1 className="title">
                        THE GAME CAFE
                    </h1>

                    <p className="subtitle">
                        Coffee • Food • Gaming
                    </p>
                </div>
            </div>
<div className="dashboard">
    {user?.role === "owner" && (
        <Card title="💰 ยอดขายรวม" value={`${totalSales} บาท`} />
    )}

    <Card title="📋 ออเดอร์ทั้งหมด" value={orders.length} />
    <Card title="🟡 กำลังทำ" value={pendingOrders} />
    
    <Card title="🟢 เสิร์ฟแล้ว" value={servedOrders} />
</div>
            {user?.role === "owner" && (
    <div className="report-toggle-box">
        <button className="btn" onClick={() => setShowDailyReport(!showDailyReport)}>
            {showDailyReport ? "ซ่อนรายงานยอดขาย" : "ดูรายงานยอดขาย"}
        </button>
    </div>
)}

{user?.role === "owner" && showDailyReport && (
    <div className="report-panel">
        <h2 className="section-title">📊 รายงานยอดขาย</h2>

        <div
    style={{
        display: "flex",
        justifyContent: "center",
        gap: "8px",
        marginBottom: "12px",
    }}
>
            {Object.keys(reportPeriodLabels).map((key) => (
                <button
                    key={key}
                    className={reportPeriod === key ? "btn btn-served" : "btn"}
                    onClick={() => setReportPeriod(key)}
                >
                    {reportPeriodLabels[key]}
                </button>
            ))}
        </div>

        <div className="report-card">
            <h3>{today}</h3>

            <p>
                <strong>ยอดขาย{reportPeriodLabels[reportPeriod]}:</strong> {currentReportSales} บาท
            </p>
            <p>
                <strong>จำนวนออเดอร์:</strong> {currentReportOrders.length} ออเดอร์
            </p>

            <h4 style={{ marginTop: "12px" }}>🛒 รายการสินค้าที่ขาย</h4>
            {itemSummaryList.length === 0 ? (
                <p>ยังไม่มีรายการสินค้าที่ขายในช่วงเวลานี้</p>
            ) : (
                <ul>
                    {itemSummaryList.map((item) => (
                        <li key={item.name}>{item.name} จำนวน {item.qty}</li>
                    ))}
                </ul>
            )}
        </div>
    </div>
)}

{user?.role === "owner" && (
<>
    <h2>🍔 เมนู</h2>

    <div className="menu-grid">
        {menu.map((item) => (
            <div
                key={item.id}
                className="menu-card"
            >
                <img
                    src={
                        item.image ||
                        "https://via.placeholder.com/300x200?text=No+Image"
                    }
                    alt={item.name}
                    className="menu-image"
                />

                <h3>{item.name}</h3>

                <p>{item.price} บาท</p>

                <button
                    className="btn"
                    onClick={() => addToCart(item)}
                >
                    เพิ่มลงตะกร้า
                </button>
            </div>
        ))}
    </div>

    <h2 className="section-title">
        🛒 ตะกร้าสินค้า
    </h2>

    <div className="cart-center">
        <div className="cart-panel">
            {cart.length === 0 ? (
                <p>ยังไม่มีสินค้า</p>
            ) : (
                <>
                    {cart.map((item, index) => (
                        <div key={index} className="cart-item">
                            <span>
                                {item.name} x {item.qty} - {item.price * item.qty} บาท
                            </span>

                            <button
                                className="delete-btn"
                                onClick={() => removeFromCart(item.id)}
                            >
                                ลบ
                            </button>
                        </div>
                    ))}

                    <div className="table-input-box">
                        <label>เลขโต๊ะ</label>

                        <input
                            type="number"
                            placeholder="เช่น 1"
                            value={tableNumber}
                            onChange={(e) => setTableNumber(e.target.value)}
                            className="table-input"
                        />
                    </div>
                </>
            )}

            <h3>รวม {total} บาท</h3>

            <button
                className="btn"
                onClick={saveOrder}
                disabled={cart.length === 0}
            >
                บันทึกออเดอร์
            </button>
        </div>
    </div>
</>
)}
            <h2 className="section-title">
                📋 Orders
            </h2>
            <div className="search-box">
                <input
                    type="number"
                    placeholder="ค้นหาเลขโต๊ะ เช่น 1"
                    value={searchTable}
                    onChange={(e) => setSearchTable(e.target.value)}
                    className="search-input"
                />
            </div>
            {filteredOrders.map((order) => (
                <div
                    key={order.id}
                    className="order-card"
                >
                    <p>
                        <strong>โต๊ะ:</strong>{" "}
                        {order.tableNumber || "-"}
                    </p>

                    <p>
                        <strong>💳 การชำระเงิน:</strong>{" "}
                        {order.paymentStatus === "pending" && "⏳ รอชำระเงิน"}
                        {order.paymentStatus === "paid" && "✅ ชำระเงินสำเร็จ"}
                        {order.paymentStatus === "failed" && "❌ การชำระเงินไม่สำเร็จ"}
                        {!order.paymentStatus && "ยังไม่มีข้อมูลการชำระเงิน"}
                    </p>

                    <div className="status-line">
                        <strong>สถานะ:</strong>

                        {order.status === "กำลังทำ" && (
                            <div className="status-pending">
                                🟡 กำลังทำ
                            </div>
                        )}

                    

                        {order.status === "เสิร์ฟแล้ว" && (
                            <div className="status-served">
                                🟢 เสิร์ฟแล้ว
                            </div>
                        )}
                    </div>

                    <p>
                        <strong>ราคารวม:</strong>{" "}
                        {order.total} บาท
                    </p>
                    
                    <p>
    <strong>เวลา:</strong>{" "}
    {formatDate(order.createdAt)}
</p>

    <div className="order-buttons">
        <button
            className={
                order.status === "กำลังทำ"
                    ? "btn btn-pending"
                    : "btn"
            }
            onClick={() =>
                updateOrderStatus(order.id, "กำลังทำ")
            }
        >
            กำลังทำ
        </button>
            
        <button
            className={
                order.status === "เสิร์ฟแล้ว"
                    ? "btn btn-served"
                    : "btn"
            }
            onClick={() =>
                updateOrderStatus(order.id, "เสิร์ฟแล้ว")
            }
        >
            เสิร์ฟแล้ว
        </button>
    </div>


                    {user?.role === "owner" && (
    <button
        className="delete-btn"
        onClick={() => deleteOrder(order.id)}
    >
        🗑 ลบ
    </button>
)}

                    <hr />

                    <div className="order-items">
  {order.items?.map((item, index) => (
    <div
      key={index}
      style={{ marginBottom: "12px" }}
    >
      <div>
        • {item.name}

        {item.size != null && <> ({item.size})</>}

        {item.sauce != null && <> {item.sauce}</>}

        {item.size == null && item.sweetness && <> ({item.sweetness})</>}

        {item.size == null && item.ice && <> 🧊 {item.ice}</>}

        {" "}x {item.qty || 1}

        {" "}
        ({item.price * (item.qty || 1)} บาท)
      </div>

      {item.note && (
        <div
          style={{
            color: "#dc2626",
            marginLeft: "18px",
            fontWeight: "bold",
          }}
        >
          📝 {item.note}
        </div>
      )}
    </div>
))}
</div>

                </div>
            ))}
        </div>
    );
}

function Card({ title, value }) {
    return (
        <div className="card">
            <h3>{title}</h3>
            <p>{value}</p>
        </div>
    );
}

export default Home;