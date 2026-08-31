import { adminDb } from "./_lib/firebase-admin.js";

async function getOmiseCharge(chargeId) {
  const response = await fetch(
    `https://api.omise.co/charges/${chargeId}`,
    {
      method: "GET",
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(
            `${process.env.OMISE_SECRET_KEY}:`
          ).toString("base64"),
      },
    }
  );

  const data = await response.json();

  if (!response.ok) {
    return null;
  }

  return data;
}

async function createOmiseCharge(amountSatang, orderId) {
  const response = await fetch(
    "https://api.omise.co/charges",
    {
      method: "POST",
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(
            `${process.env.OMISE_SECRET_KEY}:`
          ).toString("base64"),

        "Content-Type":
          "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        amount: String(amountSatang),
        currency: "THB",
        description: `THE GAME CAFE Order ${orderId}`,
        "source[type]": "promptpay",
      }),
    }
  );

  const data = await response.json();

  return {
    ok: response.ok,
    status: response.status,
    data,
  };
}

function buildResponsePayload({
  orderId,
  chargeData,
  paymentStatus,
}) {
  return {
    success: true,
    orderId,
    chargeId: chargeData.id,
    paymentStatus,
    amount: chargeData.amount,
    currency: chargeData.currency,
    scannableCode:
      chargeData.source?.scannable_code?.image?.download_uri ||
      null,
    authorizeUri: chargeData.authorize_uri || null,
    references:
      chargeData.source?.references || null,
  };
}

function isChargeStillUsable(chargeData) {
  if (!chargeData) return false;
  if (chargeData.status === "failed") return false;
  if (chargeData.status === "expired") return false;

  return true;
}

async function updateOrderPaymentWithRetry(
  orderRef,
  paymentData,
  maxAttempts = 3
) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await orderRef.update(paymentData);
      return true;
    } catch (error) {
      lastError = error;

      console.error(
        `Firestore payment update failed (attempt ${attempt}/${maxAttempts}):`,
        error
      );

      if (attempt < maxAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, 500 * attempt)
        );
      }
    }
  }

  throw lastError;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed",
    });
  }

  try {
    const { orderId } = req.body;

    if (!orderId) {
      return res.status(400).json({
        error: "orderId จำเป็นต้องมี",
      });
    }

    const orderRef = adminDb
      .collection("orders")
      .doc(orderId);

    /*
     * --------------------------------------------------
     * 1. อ่าน Order และตรวจสอบสถานะ
     * --------------------------------------------------
     */

    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      return res.status(404).json({
        error: "ไม่พบ Order นี้",
      });
    }

    const order = orderSnap.data();

    const numericTotal = Number(order.total);

    if (
      !Number.isFinite(numericTotal) ||
      numericTotal <= 0
    ) {
      return res.status(400).json({
        error: "จำนวนเงินของ Order ไม่ถูกต้อง",
      });
    }

    /*
     * --------------------------------------------------
     * 2. จ่ายแล้ว ไม่ต้องสร้าง Charge ใหม่
     * --------------------------------------------------
     */

    if (order.paymentStatus === "paid") {
      return res.status(200).json({
        success: true,
        orderId,
        alreadyPaid: true,
        paymentStatus: "paid",
      });
    }

    /*
     * --------------------------------------------------
     * 3. ถ้ามี Charge เดิมอยู่แล้ว
     * --------------------------------------------------
     */

    if (
      order.paymentStatus === "pending" &&
      order.payment?.chargeId
    ) {
      const existingCharge = await getOmiseCharge(
        order.payment.chargeId
      );

      if (existingCharge?.status === "successful") {
        return res.status(200).json({
          success: true,
          orderId,
          alreadyPaid: true,
          paymentStatus: "paid",
        });
      }

      if (isChargeStillUsable(existingCharge)) {
        return res.status(200).json(
          buildResponsePayload({
            orderId,
            chargeData: existingCharge,
            paymentStatus: "pending",
          })
        );
      }
    }

    /*
     * --------------------------------------------------
     * 4. สร้าง payment lock
     *
     * ใช้ transaction เพื่อป้องกัน request
     * หลายตัวสร้าง Charge พร้อมกัน
     * --------------------------------------------------
     */

    const lockResult = await adminDb.runTransaction(
      async (transaction) => {
        const currentSnap =
          await transaction.get(orderRef);

        if (!currentSnap.exists) {
          return {
            type: "missing",
          };
        }

        const currentOrder = currentSnap.data();

        if (
          currentOrder.paymentStatus === "paid"
        ) {
          return {
            type: "paid",
          };
        }

        if (
          currentOrder.payment?.chargeId
        ) {
          return {
            type: "existing-charge",
            chargeId:
              currentOrder.payment.chargeId,
          };
        }

        if (
          currentOrder.payment?.creating === true
        ) {
          return {
            type: "creating",
          };
        }

        transaction.update(orderRef, {
          paymentStatus: "pending",
          payment: {
            ...(currentOrder.payment || {}),
            creating: true,
          },
        });

        return {
          type: "locked",
        };
      }
    );

    /*
     * --------------------------------------------------
     * 5. จัดการผลจาก transaction
     * --------------------------------------------------
     */

    if (lockResult.type === "missing") {
      return res.status(404).json({
        error: "ไม่พบ Order นี้",
      });
    }

    if (lockResult.type === "paid") {
      return res.status(200).json({
        success: true,
        orderId,
        alreadyPaid: true,
        paymentStatus: "paid",
      });
    }

    if (
      lockResult.type === "existing-charge"
    ) {
      const existingCharge =
        await getOmiseCharge(
          lockResult.chargeId
        );

      if (
        existingCharge?.status ===
        "successful"
      ) {
        return res.status(200).json({
          success: true,
          orderId,
          alreadyPaid: true,
          paymentStatus: "paid",
        });
      }

      if (isChargeStillUsable(existingCharge)) {
        return res.status(200).json(
          buildResponsePayload({
            orderId,
            chargeData: existingCharge,
            paymentStatus: "pending",
          })
        );
      }
    }

    if (lockResult.type === "creating") {
      return res.status(409).json({
        success: false,
        orderId,
        paymentStatus: "pending",
        error:
          "กำลังสร้างรายการชำระเงิน กรุณารอสักครู่",
      });
    }

    /*
     * --------------------------------------------------
     * 6. ตอนนี้ request นี้เป็นเจ้าของ lock
     *    สามารถสร้าง Charge ได้
     * --------------------------------------------------
     */

    const MIN_CHARGE_SATANG = 2000;

    const rawAmountSatang =
      Math.round(numericTotal * 100);

    const amountSatang = Math.max(
      rawAmountSatang,
      MIN_CHARGE_SATANG
    );

    const {
      ok,
      status,
      data,
    } = await createOmiseCharge(
      amountSatang,
      orderId
    );

    if (!ok) {
      console.error(
        "Opn API error:",
        data
      );

      /*
       * สร้าง Charge ไม่สำเร็จ
       * ปลด lock เพื่อให้สามารถลองใหม่ได้
       */
      try {
        await orderRef.update({
          payment: {
            creating: false,
          },
        });
      } catch (unlockError) {
        console.error(
          "Unable to release payment creation lock:",
          unlockError
        );
      }

      return res.status(status).json({
        error:
          data?.message ||
          "ไม่สามารถสร้างรายการชำระเงินได้",
      });
    }

    /*
     * --------------------------------------------------
     * 7. Charge ถูกสร้างสำเร็จ
     *
     * บันทึก chargeId ลง Firestore
     * พร้อม retry เพื่อลดความเสี่ยงจาก
     * Firestore timeout ชั่วคราว
     * --------------------------------------------------
     */

    try {
      await updateOrderPaymentWithRetry(
        orderRef,
        {
          paymentStatus: "pending",
          payment: {
            chargeId: data.id,
            chargeStatus: data.status,
            creating: false,
          },
        }
      );
    } catch (updateError) {
      console.error(
        "CRITICAL: Charge created but Firestore update failed:",
        {
          orderId,
          chargeId: data.id,
          error: updateError,
        }
      );

      /*
       * สำคัญ:
       *
       * ห้ามลบ payment lock ออกในกรณีนี้
       * เพราะ Charge ถูกสร้างกับ Opn แล้ว
       *
       * การปลด lock จะทำให้ request ใหม่
       * สร้าง Charge ซ้ำได้
       */
      return res.status(500).json({
        error:
          "สร้างรายการชำระเงินสำเร็จ แต่ไม่สามารถบันทึกข้อมูลการชำระเงินได้ กรุณาติดต่อพนักงาน",
      });
    }

    /*
     * --------------------------------------------------
     * 8. ส่งข้อมูล QR กลับให้ Customer
     * --------------------------------------------------
     */

    return res.status(200).json(
      buildResponsePayload({
        orderId,
        chargeData: data,
        paymentStatus: "pending",
      })
    );
  } catch (error) {
    console.error(
      "create-payment error:",
      error
    );

    return res.status(500).json({
      error:
        "เกิดข้อผิดพลาดภายในระบบ",
    });
  }
}